import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Client, type SFTPWrapper } from 'ssh2'
import {
  base64WriteCommands, createTar, firstLines, remoteFileBundlePath, remoteUploadBundlePath, shellQuote,
  type ExecResult, type RemoteFiles, type RemoteHost, type RemoteShell, type RemoteStat,
} from './remote.js'

export interface SftpLike {
  mkdir(path: string): Promise<void>
  fastPut(local: string, remote: string): Promise<void>
  readFile(remote: string): Promise<Buffer | null>
  unlink(remote: string): Promise<void>
  stat(remote: string): Promise<RemoteStat | null>
  end(): Promise<void>
}

export interface SftpOptions {
  host: string
  port: number
  username: string
  privateKey?: string
  password?: string
  /** OpenSSH SHA256 fingerprint of the expected remote host key. */
  hostFingerprint?: string
}

export type Dial = (opts: SftpOptions) => Promise<SftpLike>

/**
 * One mkdirp per session with a prefix cache: a slow link pays one round trip
 * per new directory instead of re-probing every ancestor on each upload.
 */
function createMkdirp(sftp: SftpLike): (dir: string) => Promise<void> {
  const known = new Set<string>()
  return async (dir: string) => {
    const parts = dir.split('/').filter(Boolean)
    let acc = dir.startsWith('/') ? '' : '.'
    for (const part of parts) {
      acc += `/${part}`
      if (known.has(acc)) continue
      try {
        await sftp.mkdir(acc)
      } catch (error) {
        // "Already exists" arrives as generic FAILURE (or FILE_ALREADY_EXISTS) on
        // most servers. Anything that is not already a directory — permission
        // denied, a file in the way — must surface, not be swallowed.
        const existing = await sftp.stat(acc).catch(() => null)
        if (!existing?.isDirectory) throw error
      }
      known.add(acc)
    }
  }
}

export function remoteFromSftp(sftp: SftpLike, mkdir: (dir: string) => Promise<void> = createMkdirp(sftp)): RemoteFiles {
  return {
    async uploadDir(localDir, remoteDir) {
      await mkdir(remoteDir)
      const walk = async (dir: string): Promise<void> => {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name)
          const rel = relative(localDir, full).split('\\').join('/')
          const remote = `${remoteDir}/${rel}`
          if (statSync(full).isDirectory()) {
            await mkdir(remote)
            await walk(full)
          } else {
            await sftp.fastPut(full, remote)
          }
        }
      }
      await walk(localDir)
    },
    readFile: remote => sftp.readFile(remote),
    removeFile: remote => sftp.unlink(remote),
    close: () => sftp.end(),
  }
}

/** Same SFTP session plus the host operations the legacy upload path needs. */
export function remoteHostFrom(sftp: SftpLike, shell: RemoteShell): RemoteHost {
  const mkdir = createMkdirp(sftp)
  return {
    ...remoteFromSftp(sftp, mkdir),
    mkdirp: mkdir,
    put: (local, remote) => sftp.fastPut(local, remote),
    stat: remote => sftp.stat(remote),
    exec: command => shell.exec(command),
  }
}

export async function connectSftp(opts: SftpOptions, dial: Dial = defaultDial): Promise<RemoteFiles> {
  return remoteFromSftp(await dial(opts))
}

/**
 * Connect with the exec+base64 transport.
 *
 * This is the default because the evaluation hosts often ship an SSH server
 * without `sftp-server` (`Received exit code 127 while establishing SFTP
 * session`). Every operation — upload, read, stat, remove — runs through
 * `exec`, so no SFTP subsystem is requested at all.
 * @param opts - SSH endpoint and authentication.
 * @returns a host whose uploads are in-process tar streams.
 */
export async function connectRemote(opts: SftpOptions): Promise<RemoteHost> {
  // Client's event overloads are wider than the ready/error/exec subset this session uses.
  return openExecRemote(new Client() as unknown as RemoteClient, opts)
}

/**
 * Format one failed exec into a message carrying the first 20 stderr lines.
 * The remote side is the only place the actionable line appears, so it must
 * survive into the report instead of being replaced by a bare exit code.
 */
function execFailure(what: string, result: ExecResult): Error {
  const detail = firstLines(result.stderr, 20) || firstLines(result.stdout, 20)
  return new Error(`${what} failed (exit ${result.code})${detail === '' ? '' : `:\n${detail}`}`)
}

/** A {@link RemoteHost} whose entire transfer path is `exec` + base64 + tar. */
export function remoteFromShell(
  shell: RemoteShell,
  end: () => void,
  token: () => string = () => randomUUID(),
): RemoteHost {
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    end()
  }
  const run = async (command: string, what: string): Promise<ExecResult> => {
    const result = await shell.exec(command)
    if (result.code !== 0) throw execFailure(what, result)
    return result
  }
  const writeBundle = async (remotePath: string, bytes: Uint8Array): Promise<void> => {
    const parent = remotePath.slice(0, remotePath.lastIndexOf('/')) || '.'
    await run(`mkdir -p -- ${shellQuote(parent)}`, `mkdir ${parent}`)
    for (const command of base64WriteCommands(remotePath, bytes)) {
      await run(command, `write ${remotePath}`)
    }
  }
  const removeQuietly = async (remotePath: string): Promise<void> => {
    await shell.exec(`rm -f -- ${shellQuote(remotePath)}`)
  }

  return {
    async uploadDir(localDir, remoteDir) {
      const baseDir = remoteDir.slice(0, remoteDir.lastIndexOf('/')) || '.'
      const bundle = remoteUploadBundlePath(baseDir, token())
      try {
        await run(`mkdir -p -- ${shellQuote(remoteDir)}`, `mkdir ${remoteDir}`)
        await writeBundle(bundle, createTar(localDir))
        await run(`base64 -d < ${shellQuote(bundle)} | tar -xf - -C ${shellQuote(remoteDir)}`, `extract into ${remoteDir}`)
      } finally {
        await removeQuietly(bundle)
      }
    },
    async readFile(remotePath) {
      const quoted = shellQuote(remotePath)
      const result = await shell.exec(
        `if [ -f ${quoted} ]; then base64 -w 0 ${quoted} 2>/dev/null || base64 ${quoted}; else exit 44; fi`,
      )
      if (result.code === 44) return null
      if (result.code !== 0) throw execFailure(`read ${remotePath}`, result)
      return new Uint8Array(Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64'))
    },
    async readFileWithin(remotePath, roots, maxBytes) {
      const script = [
        'import base64, os, pathlib, sys',
        'target = pathlib.Path(sys.argv[1]).resolve()',
        'limit = int(sys.argv[2])',
        'roots = [pathlib.Path(p).resolve() for p in sys.argv[3:]]',
        "if not any(root != pathlib.Path(root.anchor) and root in target.parents for root in roots): sys.exit('resolved remote path is outside allowed roots')",
        'if not target.is_file(): sys.exit(44)',
        "with target.open('rb') as handle: data = handle.read(limit + 1)",
        "if len(data) > limit: sys.exit('remote file exceeds read limit')",
        "sys.stdout.write(base64.b64encode(data).decode('ascii'))",
      ].join('\n')
      const command = 'PY=$(command -v python3 || command -v python) || exit 127; '
        + `"$PY" -c ${shellQuote(script)} ${shellQuote(remotePath)} ${maxBytes} ${roots.map(shellQuote).join(' ')}`
      const result = await shell.exec(command)
      if (result.code === 44) return null
      if (result.code !== 0) throw execFailure('bounded remote read', result)
      return new Uint8Array(Buffer.from(result.stdout.trim(), 'base64'))
    },
    async removeFile(remotePath) {
      await run(`rm -f -- ${shellQuote(remotePath)}`, `remove ${remotePath}`)
    },
    async mkdirp(remoteDir) {
      await run(`mkdir -p -- ${shellQuote(remoteDir)}`, `mkdir ${remoteDir}`)
    },
    async put(localPath, remotePath) {
      const baseDir = remotePath.slice(0, remotePath.lastIndexOf('/')) || '.'
      const bundle = remoteFileBundlePath(baseDir, token())
      try {
        await writeBundle(bundle, readFileSync(localPath))
        await run(`base64 -d < ${shellQuote(bundle)} > ${shellQuote(remotePath)}`, `write ${remotePath}`)
      } finally {
        await removeQuietly(bundle)
      }
    },
    async stat(remotePath) {
      const quoted = shellQuote(remotePath)
      const result = await shell.exec(`if [ -d ${quoted} ]; then echo dir; elif [ -f ${quoted} ]; then echo file; else exit 44; fi`)
      if (result.code === 44) return null
      if (result.code !== 0) throw execFailure(`stat ${remotePath}`, result)
      const kind = result.stdout.trim()
      return { isFile: kind === 'file', isDirectory: kind === 'dir' }
    },
    exec: command => shell.exec(command),
    close,
  }
}

export function isMissingSftpError(err: unknown): boolean {
  // ssh2 SFTP sets code to numeric 2 (NO_SUCH_FILE), not the string ENOENT.
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  return code === 2 || code === 'ENOENT'
}

interface DialClient {
  on(event: 'ready', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
  connect(config: { host: string; port: number; username: string; privateKey?: string; password?: string }): this
  sftp(callback: (err: Error | undefined, sftp: SFTPWrapper) => void): this
  end(): void
}

export interface ShellChannel {
  on(event: 'data' | 'exit' | 'close' | 'error', listener: (...args: any[]) => void): unknown
  stderr: { on(event: 'data', listener: (...args: any[]) => void): unknown }
  destroy?: () => void
}

/** A legal 8 MiB download is base64 on the wire, plus a short diagnostic. */
export const LEGAL_DOWNLOAD_BYTES = 8 * 1024 * 1024
/** Bound for one exec stream. Above this a runaway remote can exhaust the process. */
export const STREAM_BYTE_CAP = Math.ceil(LEGAL_DOWNLOAD_BYTES / 3) * 4 + 64 * 1024

export interface ShellClient {
  exec(command: string, callback: (err: Error | undefined, stream: ShellChannel) => void): void
}

export interface RemoteClient extends DialClient {
  exec(command: string, callback: (err: Error | undefined, stream: ShellChannel) => void): void
}

/** Wraps `client.exec` into one promise per command: stdout/stderr collected, exit code kept. */
export function shellFromClient(client: ShellClient, byteCap = STREAM_BYTE_CAP): RemoteShell {
  return {
    exec(command, signal?: AbortSignal) {
      return new Promise<ExecResult>((resolve, reject) => {
        if (signal?.aborted) {
          resolve({ code: 1, stdout: '', stderr: 'cancelled', exitConfirmed: false })
          return
        }
        client.exec(command, (error, stream) => {
          if (error) {
            reject(error)
            return
          }
          let stdout = ''
          let stderr = ''
          let stdoutBytes = 0
          let stderrBytes = 0
          let truncated = false
          let code: number | undefined
          let exitSignalName: string | undefined
          let settled = false
          const finish = (closeCode?: number | null) => {
            if (settled) return
            settled = true
            if (truncated) {
              resolve({
                code: code ?? 1,
                stdout,
                stderr: [stderr.trimEnd(), `command output exceeded ${byteCap} bytes`].filter(Boolean).join('\n'),
                // A local cap is not a remote exit. Cleanup may run only after one.
                ...(code === undefined ? { exitConfirmed: false } : {}),
                outputExceeded: true,
              })
              return
            }
            const exitCode = code ?? (exitSignalName === undefined && typeof closeCode === 'number' ? closeCode : undefined)
            const diagnostic = exitSignalName ? `SSH command terminated by ${exitSignalName}` : 'SSH channel closed without an exit status'
            resolve({ code: exitCode ?? 1, stdout, stderr: exitCode === undefined
              ? [stderr.trimEnd(), diagnostic].filter(Boolean).join('\n') : stderr,
              ...(exitCode === undefined ? { exitConfirmed: false } : {}),
            })
          }
          const overflow = (which: 'stdout' | 'stderr') => {
            if (truncated) return
            truncated = true
            const note = `\n[truncated: ${which} exceeded ${byteCap} bytes]\n`
            if (which === 'stdout') stdout += note
            else stderr += note
            stream.destroy?.()
            finish()
          }
          stream.on('data', (chunk: Buffer) => {
            if (truncated) return
            if (stdoutBytes + chunk.length > byteCap) {
              overflow('stdout')
              return
            }
            stdoutBytes += chunk.length
            stdout += chunk.toString('utf8')
          })
          stream.stderr.on('data', (chunk: Buffer) => {
            if (truncated) return
            if (stderrBytes + chunk.length > byteCap) {
              overflow('stderr')
              return
            }
            stderrBytes += chunk.length
            stderr += chunk.toString('utf8')
          })
          stream.on('exit', (exitCode: number | null, exitSignal?: string) => {
            if (typeof exitCode === 'number') code = exitCode
            else exitSignalName = exitSignal
          })
          stream.on('close', finish)
          stream.on('error', (streamError: Error) => {
            if (settled || truncated) return
            settled = true
            reject(streamError)
          })
          const onAbort = () => {
            if (settled) return
            settled = true
            stream.destroy?.()
            resolve({ code: 1, stdout, stderr: [stderr.trimEnd(), 'cancelled'].filter(Boolean).join('\n'), exitConfirmed: false })
          }
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      })
    },
  }
}

function sftpLike(sftp: SFTPWrapper, end: () => void): SftpLike {
  return {
    mkdir: path => new Promise((res, rej) => sftp.mkdir(path, err => err ? rej(err) : res())),
    fastPut: (local, remote) => new Promise((res, rej) => sftp.fastPut(local, remote, err => err ? rej(err) : res())),
    readFile: remote => new Promise((res, rej) => {
      sftp.readFile(remote, (err, data) => {
        if (err && isMissingSftpError(err)) res(null)
        else if (err) rej(err)
        else res(data)
      })
    }),
    unlink: remote => new Promise((res, rej) => {
      sftp.unlink(remote, err => {
        if (err && !isMissingSftpError(err)) rej(err)
        else res()
      })
    }),
    stat: remote => new Promise((res, rej) => {
      sftp.stat(remote, (err, stats) => {
        if (err && isMissingSftpError(err)) res(null)
        else if (err) rej(err)
        else res({ isFile: stats.isFile(), isDirectory: stats.isDirectory() })
      })
    }),
    end: async () => { end() },
  }
}

function connectConfig(opts: SftpOptions, reject: (error: Error) => void) {
  const fingerprint = opts.hostFingerprint?.trim()
  if (fingerprint && !/^SHA256:[A-Za-z0-9+/]{43}$/u.test(fingerprint)) {
    throw new Error('hostFingerprint must be an OpenSSH SHA256 fingerprint')
  }
  return {
    host: opts.host,
    port: opts.port,
    username: opts.username,
    ...(opts.privateKey !== undefined ? { privateKey: opts.privateKey } : {}),
    ...(opts.password !== undefined ? { password: opts.password } : {}),
    ...(fingerprint ? {
      hostVerifier: (key: Buffer) => {
        const received = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')}`
        if (received === fingerprint) return true
        reject(new Error(`SSH host key mismatch: expected ${fingerprint}, received ${received}. Verify the received fingerprint through a trusted channel before updating the pin.`))
        return false
      },
    } : {}),
  }
}

/** Opens one SFTP session; `end` is idempotent so `close()` may be called twice safely. */
function openSession<T>(client: DialClient, opts: SftpOptions, build: (sftp: SFTPWrapper, end: () => void) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      client.end()
    }
    client.on('ready', () => {
      client.sftp((error, sftp) => {
        if (error) {
          end()
          reject(error)
          return
        }
        resolve(build(sftp, end))
      })
    }).on('error', reject).connect(connectConfig(opts, reject))
  })
}

export function openSftp(client: DialClient, opts: SftpOptions): Promise<SftpLike> {
  return openSession(client, opts, (sftp, end) => sftpLike(sftp, end))
}

export function openRemote(client: RemoteClient, opts: SftpOptions): Promise<RemoteHost> {
  return openSession(client, opts, (sftp, end) => remoteHostFrom(sftpLike(sftp, end), shellFromClient(client)))
}

/** Open one SSH exec session without ever requesting the SFTP subsystem. */
export function openExecRemote(client: RemoteClient, opts: SftpOptions): Promise<RemoteHost> {
  return new Promise((resolve, reject) => {
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      client.end()
    }
    client.on('ready', () => {
      resolve(remoteFromShell(shellFromClient(client), end))
    }).on('error', reject).connect(connectConfig(opts, reject))
  })
}

function defaultDial(opts: SftpOptions): Promise<SftpLike> {
  // Client's event overloads are wider than the ready/error/sftp subset this session uses.
  return openSftp(new Client() as DialClient, opts)
}
