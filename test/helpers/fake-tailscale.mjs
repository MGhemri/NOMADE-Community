// A tiny model of `tailscale serve/funnel` state: forwards per TCP port + the AllowFunnel flags.
// Used to test the transactional opening of the public address without a real Tailscale.
export const target = {host: 'nomade.example.invalid', adminPort: 8443};

export function fakeTailscale({host = target.host, initial = {8443: '127.0.0.1:8443'}, failFunnel = {}, failOff = false, stickyFlag = false, unreadable = false, privateConsoleDown = false} = {}) {
  const state = {TCP: Object.fromEntries(Object.entries(initial).map(([p, f]) => [p, {TCPForward: f}])), AllowFunnel: {}};
  const calls = [];
  let funnelCalls = 0;
  const run = async (command, args) => {
    const line = args.join(' ');
    calls.push(line);
    if (line === 'serve status --json') return unreadable ? {code: 1, out: 'error'} : {code: 0, out: JSON.stringify(state)};
    if (line === 'funnel reset') {
      if (failOff) return {code: 1, out: 'cannot reset'};
      state.TCP = {}; state.AllowFunnel = {}; return {code: 0, out: ''};
    }
    const on = /^funnel --bg --tcp (\d+) tcp:\/\/(.+)$/.exec(line);
    if (on) {
      funnelCalls += 1;
      const failure = failFunnel[funnelCalls];
      if (failure) return {code: 1, out: failure};
      state.TCP[on[1]] = {TCPForward: on[2]}; state.AllowFunnel[`${host}:${on[1]}`] = true;
      return {code: 0, out: ''};
    }
    const off = /^funnel --tcp=(\d+) tcp:\/\/(.+) off$/.exec(line);
    if (off) {
      if (failOff) return {code: 1, out: 'cannot turn off'};
      delete state.TCP[off[1]];
      if (!stickyFlag) delete state.AllowFunnel[`${host}:${off[1]}`];
      return {code: 0, out: ''};
    }
    const serve = /^serve --bg --tcp=(\d+) tcp:\/\/(.+)$/.exec(line);
    if (serve) { state.TCP[serve[1]] = {TCPForward: serve[2]}; return {code: 0, out: ''}; }
    return {code: 1, out: 'unexpected ' + line};
  };
  const mutating = () => calls.filter(c => c !== 'serve status --json');
  return {run, state, calls, mutating, probeLocal: async () => !privateConsoleDown};
}
