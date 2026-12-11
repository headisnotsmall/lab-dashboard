import { execFile } from 'child_process'
import { promisify } from 'util'
import { Device } from '@prisma/client'
import { prisma } from './db'
import { logHardwareChanges } from './hardware-history'

export type SyncStatus = 'success' | 'error' | 'offline'
export type SyncSource = 'manual' | 'auto'

const execFileAsync = promisify(execFile)
const SAA_PATH = '/app/bin/saa'

/** 錯誤訊息會寫進 SyncLog 給大家看，不能帶出密碼 */
function redact(text: string, secrets: string[]) {
  return secrets.filter(Boolean).reduce((t, sec) => t.split(sec).join('***'), text)
}

async function runSaa(bmcIp: string, password: string, command: string): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(
      SAA_PATH,
      ['-i', bmcIp, '-u', 'ADMIN', '-p', password, '-c', command],
      { timeout: 120000 }
    )
    if (stderr) console.error(`saa stderr [${command}]:`, redact(stderr, [password]))
    return stdout
  } catch (err) {
    // execFile 的 message 只有「Command failed: <整串指令>」，真正原因在 stdout/stderr
    const e = err as { killed?: boolean; code?: unknown; stdout?: string; stderr?: string }
    const detail = (e.stderr || e.stdout || '').trim().split('\n').filter(Boolean).slice(-3).join(' / ')
    const reason = e.killed ? '逾時（120 秒）'
      : e.code === 'ENOENT' ? `找不到 SAA 執行檔（${SAA_PATH}）`
      : detail || `exit code ${e.code ?? '?'}`
    throw new Error(redact(`SAA ${command} 失敗：${reason}`, [password]))
  }
}

/**
 * 先用預設 ADMIN/ADMIN，失敗且設備有 Unipassword（Supermicro BMC 出廠唯一密碼）時再試一次。
 * 回傳能用的密碼，後續指令沿用。
 */
async function runSaaWithFallback(device: Device, command: string): Promise<{ out: string; password: string }> {
  const candidates = Array.from(new Set(['ADMIN', device.unipassword].filter(Boolean)))
  let lastErr: unknown
  for (const password of candidates) {
    try {
      return { out: await runSaa(device.bmcIp, password, command), password }
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

function parseCpu(output: string): string {
  const blocks = output.match(/\[CPU\(\d+\)\]([\s\S]*?)(?=\[CPU\(|\[MEM\(|Add-on|$)/g) || []
  const versions = blocks
    .map(b => { const m = b.match(/Version:\s+(.+)/); return m ? m[1].trim() : null })
    .filter((v): v is string => !!v)
  if (!versions.length) return ''
  const unique = Array.from(new Set(versions))
  return unique.length === 1 && versions.length > 1
    ? `${unique[0]} x${versions.length}`
    : unique[0] || ''
}

function parseRam(output: string): string {
  const blocks = output.match(/\[MEM\(\d+\)\]([\s\S]*?)(?=\[MEM\(|Add-on|$)/g) || []

  interface Dimm { sizeGB: number; type: string; moduleType: string; speed: string; manufacturer: string }
  const dimms: Dimm[] = blocks
    .filter(b => !b.includes('N/A'))
    .map(b => {
      const sizeMB = b.match(/Size:\s+(\d+)\s+MB/)
      const type = b.match(/Device Type:\s+(\S+)/)
      const mod = b.match(/Module Type:\s+(\S+)/)
      // 優先取 DIMM 可容許最高速度（SMBIOS Type 17 "Speed"），沒有才退回實際運作速度（Configured）
      const spd = b.match(/(?:^|\n)[ \t]*Speed:\s+(\d+)\s*(MT\/s|MHz)/)
        ?? b.match(/Configured (?:Memory |Clock )?Speed:\s+(\d+)\s*(MT\/s|MHz)/)
      const mfr = b.match(/Manufacturer:\s+(.+)/)
      if (!sizeMB || !type) return null
      return {
        sizeGB: Math.round(parseInt(sizeMB[1]) / 1024),
        type: type[1],
        moduleType: mod?.[1]?.trim() || '',
        speed: spd ? `${spd[1]}${spd[2]}` : '',
        manufacturer: mfr?.[1]?.trim() || '',
      }
    })
    .filter((d): d is Dimm => d !== null)

  if (!dimms.length) return ''

  const groups: Record<string, number> = {}
  let totalGB = 0
  for (const d of dimms) {
    const key = `${d.sizeGB}GB ${d.type}${d.moduleType ? ` ${d.moduleType}` : ''}${d.speed ? ` ${d.speed}` : ''}${d.manufacturer ? ` (${d.manufacturer})` : ''}`
    groups[key] = (groups[key] || 0) + 1
    totalGB += d.sizeGB
  }

  const totalStr = totalGB >= 1024 ? `${totalGB / 1024}TB` : `${totalGB}GB`
  const parts = Object.entries(groups).map(([k, cnt]) => `${k} x${cnt}`)
  return `${parts.join(', ')} (${totalStr})`
}

function parseBmcVersion(output: string): string {
  const m = output.match(/Firmware revision[.\s]+(\S+)/)
  return m ? m[1].trim() : ''
}

function parseBiosVersion(output: string): string {
  const m = output.match(/BIOS version[.\s]+(\S+)/)
  return m ? m[1].trim() : ''
}

function parseBmcMac(output: string): string {
  const m = output.match(/BMC MAC address[.\s]+([\w:]+)/)
  if (!m) return ''
  const raw = m[1].trim()
  // normalize to XX:XX:XX:XX:XX:XX
  if (raw.includes(':')) return raw.toUpperCase()
  return raw.toUpperCase().match(/.{2}/g)?.join(':') || raw
}

function parseSerialNumber(output: string): string {
  // Under "System" section
  const sysSection = output.match(/^System\s*={3,}([\s\S]*?)(?=\n[A-Z][^\n]+\n={3,})/m)
  if (!sysSection) return ''
  const m = sysSection[1].match(/Serial Number:[^\S\n]*(\S+)/)
  return m ? m[1].trim() : ''
}

function parseGpuInfo(output: string): string {
  // Output format: [GPU N] section headers with "Model : ..." on the next lines
  const blocks = output.match(/\[GPU\s+\d+\]([\s\S]*?)(?=\n\[|$)/g) || []
  const models = blocks
    .map(b => { const m = b.match(/^\s*Model\s*:\s*(.+)/m); return m ? m[1].trim() : null })
    .filter((v): v is string => !!v)
  if (!models.length) return ''
  const unique = Array.from(new Set(models))
  return unique.length === 1 && models.length > 1
    ? `${unique[0]} x${models.length}`
    : unique[0] || ''
}

export async function writeSyncLog(deviceId: number, status: SyncStatus, fields: string[], errorMessage = '', source: SyncSource = 'manual') {
  try {
    await prisma.syncLog.create({
      data: { deviceId, status, source, updatedFields: JSON.stringify(fields), errorMessage },
    })
    // Keep last 50 per device
    const old = await prisma.syncLog.findMany({
      where: { deviceId },
      orderBy: { createdAt: 'desc' },
      skip: 50,
      select: { id: true },
    })
    if (old.length > 0) {
      await prisma.syncLog.deleteMany({ where: { id: { in: old.map(r => r.id) } } })
    }
  } catch (e) {
    console.error('writeSyncLog failed:', e)
  }
}

/**
 * 透過 SAA 抓取硬體資訊並寫回 DB；成功或失敗都會寫 SyncLog。
 * 失敗時 throw，讓呼叫端決定怎麼回應。
 */
export async function syncDevice(device: Device, opts: { source: SyncSource; operator?: string }) {
  if (!device.bmcIp) throw new Error('此設備沒有設定 BMC IP')
  try {
    // 循序執行，避免同時打爆 BMC
    const { out: assetOut, password } = await runSaaWithFallback(device, 'checkassetinfo')
    const sysOut   = await runSaa(device.bmcIp, password, 'getsysteminfo')
    const gpuOut   = await runSaa(device.bmcIp, password, 'GetGPUInfo').catch(() => '')

    const updates: Record<string, string> = {}

    const cpu = parseCpu(assetOut)
    const ram = parseRam(assetOut)
    const sn  = parseSerialNumber(assetOut)
    const bmc = parseBmcVersion(sysOut)
    const bios = parseBiosVersion(sysOut)
    const bmcMac = parseBmcMac(sysOut)
    const gpu = parseGpuInfo(gpuOut)

    if (cpu)    updates.cpuInfo      = cpu
    if (ram)    updates.ramInfo      = ram
    if (sn)     updates.serialNumber = sn
    if (bmc)    updates.bmcVersion   = bmc
    if (bios)   updates.biosVersion  = bios
    if (bmcMac) updates.bmcMac       = bmcMac
    if (gpu)    updates.gpuInfo      = gpu

    await logHardwareChanges(device.id, device as Record<string, unknown>, updates, 'saa', opts.operator ?? '')
    await prisma.device.update({ where: { id: device.id }, data: updates })
    // 只記真的有變的欄位，不然每次都列同樣 6 個欄位看不出差別
    const old = device as unknown as Record<string, unknown>
    const changed = Object.keys(updates).filter(k => updates[k] !== String(old[k] ?? ''))
    await writeSyncLog(device.id, 'success', changed, '', opts.source)
    return updates
  } catch (err) {
    const msg = redact(err instanceof Error ? err.message : 'Unknown error', [device.unipassword])
    await writeSyncLog(device.id, 'error', [], msg, opts.source)
    throw new Error(msg)
  }
}
