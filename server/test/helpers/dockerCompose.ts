import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

export const hasDocker = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0

/** Builds may take longer than Vitest's RPC deadline. Keep its worker responsive. */
async function compose(...args: string[]): Promise<void> {
  const child = spawn('docker', ['compose', '-f', 'test/docker/docker-compose.yml', ...args], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    stdio: 'inherit',
  })
  const [code, signal] = await once(child, 'exit')
  if (code !== 0) throw new Error(`docker compose ${args[0]} exited with ${signal ?? code}`)
}

export function composeUp() {
  return compose('up', '-d', '--build', '--wait')
}

export function composeDown() {
  return compose('down', '-v')
}
