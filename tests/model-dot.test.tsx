import { expect, mock, test } from 'claude-code/testing'

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface}: footer dot follows the current model`, async ($, on) => {
    let current = 'opus[1m]'
    on('session.model', () => ({ value: current }))
    on('session.usage', () => ({ value: { rateLimits: [], context: { window: 200_000 } } }) as never)
    on('session.start', (_, e) => e as never)
    on('ui.status', () => ({ value: undefined }) as never)
    on('classic.PostModelSwitch', () => ({ value: {} }) as never)
    mock.clock(on)
    await $.session.start({ source: 'startup', cwd: '/tmp', surface } as never)
    const ui = await $.ui.mount({ plugin: 'usage-bar', surface, component: 'SessionMode', props: { modes: [] } })
    expect(JSON.stringify(await ui.drawn())).toContain('#D97757')

    current = 'claude-fable-5-2'
    await $.classic.PostModelSwitch({ from_model: 'claude-opus-5-5', to_model: 'claude-fable-5-2', requested_model: 'claude-fable-5-2', source: 'picker' } as never)
    expect(JSON.stringify(await ui.drawn())).toContain('#7C6FD6')
    await ui.unmount()
  })

  test(`${surface}: no /swap command is registered`, async ($, on) => {
    const registered: string[] = []
    on('session.model', () => ({ value: 'opus[1m]' }))
    on('command.register', (_, e) => {
      registered.push(e.name)
      return { value: { command: e.name } } as never
    })
    on('session.usage', () => ({ value: { rateLimits: [], context: { window: 200_000 } } }) as never)
    on('session.start', (_, e) => e as never)
    on('ui.status', () => ({ value: undefined }) as never)
    mock.clock(on)
    await $.session.start({ source: 'startup', cwd: '/tmp', surface } as never)
    expect(registered).toEqual([])
  })
}
