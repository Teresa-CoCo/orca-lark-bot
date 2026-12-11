// Minimal Node.js built-in ambient types for the trusted-worker runtime.
// Orca's generated .orca/types/tsconfig.json omits @types/node by default so plugins stay
// self-contained without requiring node_modules.

declare const process: {
  readonly pid: number
  readonly platform?: string
  readonly env: Record<string, string | undefined>
  cwd(): string
}

type NodeBufferEncoding = 'utf8' | 'base64' | 'base64url' | 'hex'
type NodeBufferLike = Uint8Array & { toString(encoding?: NodeBufferEncoding): string }

interface BufferConstructor {
  from(input: string, encoding?: NodeBufferEncoding): NodeBufferLike
  from(input: Uint8Array | ArrayBuffer | readonly number[]): NodeBufferLike
  concat(list: readonly Uint8Array[]): NodeBufferLike
}

declare const Buffer: BufferConstructor

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
  export function randomBytes(size: number): Uint8Array & { toString(encoding: 'hex' | 'base64'): string }
  export function randomInt(min: number, max: number): number
  export function randomUUID(): string
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

declare module 'node:http' {
  export interface IncomingHttpHeaders {
    authorization?: string
    'content-type'?: string
    [key: string]: string | string[] | undefined
  }
  export interface IncomingMessage {
    method?: string
    url?: string
    headers: IncomingHttpHeaders
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    destroy(): void
  }
  export interface ServerResponse {
    statusCode: number
    setHeader(name: string, value: string): void
    end(body?: string): void
  }
  export interface AddressInfo {
    address: string
    family: string
    port: number
  }
  export interface Server {
    listen(port: number, host: string, cb?: () => void): this
    close(cb?: (err?: Error) => void): this
    address(): AddressInfo | string | null
    unref(): this
    on(event: 'error', listener: (err: Error) => void): this
  }
  export function createServer(
    listener: (req: IncomingMessage, res: ServerResponse) => void
  ): Server
}

declare module 'node:fs/promises' {
  export interface FileStats {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }
  export interface FileHandle {
    write(
      buffer: Uint8Array,
      offset?: number,
      length?: number,
      position?: number | null
    ): Promise<{ bytesWritten: number; buffer: Uint8Array }>
    close(): Promise<void>
  }
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: 'utf8' | { encoding?: 'utf8'; mode?: number }
  ): Promise<void>
  export function open(path: string, flags: string, mode?: number): Promise<FileHandle>
  export function chmod(path: string, mode: number): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<NodeBufferLike>
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<FileStats>
  export function lstat(path: string): Promise<FileStats>
  export function realpath(path: string): Promise<string>
  export function truncate(path: string, len?: number): Promise<void>
  export function access(path: string): Promise<void>
  export function symlink(target: string, path: string): Promise<void>
  export function utimes(path: string, atime: number | Date, mtime: number | Date): Promise<void>
}

declare module 'node:zlib' {
  export function gzipSync(input: Uint8Array | string): NodeBufferLike
  export function gunzipSync(input: Uint8Array): NodeBufferLike
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export const sep: string
  export function basename(p: string): string
  export function dirname(p: string): string
  export function extname(p: string): string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
}

declare module 'node:child_process' {
  export interface ChildProcessWithOutputStreams {
    stdout: {
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    stderr: {
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    on(event: 'exit', listener: (code: number | null, signal: string | null) => void): void
    on(event: 'close', listener: (code: number | null, signal: string | null) => void): void
    on(event: 'error', listener: (err: Error) => void): void
    kill(signal?: string): boolean
    unref?(): void
  }
  export interface ChildProcessWithoutNullStreams extends ChildProcessWithOutputStreams {
    stdin: { write(chunk: string): boolean; end(): void }
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options: { env?: Record<string, string | undefined>; cwd?: string; stdio: ['ignore', 'pipe', 'pipe'] }
  ): ChildProcessWithOutputStreams
  export function spawn(
    command: string,
    args: readonly string[],
    options?: { env?: Record<string, string | undefined>; cwd?: string; stdio?: ['pipe', 'pipe', 'pipe'] }
  ): ChildProcessWithoutNullStreams
}
