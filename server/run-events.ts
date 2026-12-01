import type { ServerResponse } from 'node:http'
import type { Runner } from './runner'

// Send a complete snapshot on connect/reconnect. Coalesce bursts of tokens so
// slower clients can catch up in a single write without replaying old updates.
export function streamRun(res: ServerResponse, runner: Runner, id: string) {
  const initial = runner.snapshot(id)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let blocked = false
  function send(run = runner.snapshot(id)) {
    blocked = !res.write('data: ' + JSON.stringify(run) + '\n\n')
    if (run.finishedAt) res.end()
  }
  function schedule() {
    if (timer || blocked || res.destroyed || res.writableEnded) return
    timer = setTimeout(() => {
      timer = undefined
      send()
    }, 75)
  }
  const unsubscribe = runner.onUpdate(id, schedule)
  res.on('drain', () => {
    blocked = false
    schedule()
  })
  const heartbeat = setInterval(() => {
    if (!blocked) blocked = !res.write(': keep-alive\n\n')
  }, 15000)
  res.once('close', () => {
    unsubscribe()
    clearTimeout(timer)
    clearInterval(heartbeat)
  })
  send(initial)
}
