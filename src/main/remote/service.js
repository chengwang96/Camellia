'use strict';

const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { RemoteAccess } = require('./access');
const { RemoteReadModel } = require('./read-model');
const { RemoteGateway } = require('./gateway');
const { RemoteCommands } = require('./commands');
const { RemoteMessageQueue } = require('./message-queue');
const { TailscaleAPI } = require('./tailscale-api');
const { TailnetTrust } = require('./tailnet-trust');
const { tailscaleHostname } = require('./embedded-network');
const { LanAccess, LanDiscovery, LanIdentity, addressSignature, chooseLanAddress } = require('./lan');
const { FeishuChannel } = require('./feishu');

function createRemoteService({ dataDir, manager, networkFactory, apiRoutes = null, desktopRestart = null, getDiscussions = null, accountUsage = null, computerUse = null,
  guard = null, lanFirewall = null, macLanPermissions = null, preferences = () => ({}), setComputerName = () => '', saveTailscaleFollow = () => {}, safeStorage = null, openExternal = null, onFeishuState = null, log = () => {}, verboseLog = null }) {
  const trace = verboseLog || log.verbose || (() => {});
  let gateway = null, lanGateway = null, access = null, network = null, busy = false, enabled = false, closed = false;
  let lanAccess = null, lanIdentity = null, lanDiscovery = null, lanRuntime = null, lanMonitor = null, lanSignature = '';
  let lanFirewallStatus = '';
  let startupChecked = false, monitor = null, attachmentMaintenance = null, retryDelay = 1000, retryAt = 0;
  let recovering = null, diagnosing = false, sourceDeviceId = '', sourceAddress = '';
  let feishu = null, feishuCommands = null;
  const tailscale = new TailscaleAPI({ file: path.join(dataDir, 'remote', 'tailscale-oauth.json'), safeStorage, openExternal });
  const tailnetTrust = new TailnetTrust({ file: path.join(dataDir, 'remote', 'tailnet-trust.json') });
  const messageQueue = new RemoteMessageQueue({
    file: path.join(dataDir, 'remote', 'message-queue.json'),
    manager,
  });
  manager.remoteQueue = messageQueue;
  let tailscaleRevision = 0;
  function refreshTailscaleView() {
    const revision = ++tailscaleRevision;
    void tailscale.status({ sourceDeviceId, sourceAddress }).then(view => {
      if (!closed && revision === tailscaleRevision) tailscaleView = view;
    }).catch(error => {
      if (!closed && revision === tailscaleRevision) tailscaleView = { ...(tailscaleView || {}), state: 'error', error: error.message };
    });
  }
  function setSourceDeviceId(value, address = sourceAddress) {
    const nextId = typeof value === 'string' && value ? value : sourceDeviceId;
    const nextAddress = typeof address === 'string' && address ? address : sourceAddress;
    if (nextId === sourceDeviceId && nextAddress === sourceAddress) return;
    sourceDeviceId = nextId;
    sourceAddress = nextAddress;
    tailscale.statusCache = null;
    refreshTailscaleView();
  }
  let tailscaleView;
  try {
    const saved = tailscale.saved();
    tailscaleView = saved ? { configured: true, clientId: saved.clientId, state: 'checking', changedAcl: false }
      : { configured: false, state: 'unconfigured', changedAcl: false };
  } catch (error) {
    tailscaleView = { configured: true, state: 'invalid', error: error.message, changedAcl: false };
  }
  if (tailscaleView.state === 'checking') {
    refreshTailscaleView();
  }
  const attachmentReferences = () => ({
    references: [gateway?.commands?.queue.entries || [], ...(gateway?.commands?.pendingAttachments.values() || []),
      ...(gateway?.discussions?.pendingAttachments.values() || [])],
    active: Boolean(gateway?.commands?.pendingAttachments.size || gateway?.discussions?.pendingAttachments.size),
  });
  const reader = new RemoteReadModel(manager);
  function lanView() {
    const identity = lanIdentity?.peek() || {};
    return {
      ...(lanAccess?.view() || { enabled: false, allowJoin: false, hasPin: false, pin: '', computerId: identity.computerId || '' }),
      running: Boolean(lanGateway?.server),
      address: lanGateway?.url || null,
      host: lanRuntime?.address || null,
      port: lanRuntime?.port || null,
      fingerprint: identity.fingerprint || '',
      computerId: identity.computerId || lanAccess?.computerId?.() || '',
      ...(lanFirewallStatus ? { firewall: lanFirewallStatus } : {}),
      ...(macLanPermissions ? { macPermissionPanels: macLanPermissions.panels } : {}),
      ...(lanRuntime?.error ? { error: lanRuntime.error } : {}),
    };
  }
  function transportInfo() {
    const transports = {};
    if (lanGateway?.server) transports.lan = {
      protocol: 1,
      url: lanGateway.url,
      fingerprint: lanIdentity?.peek().fingerprint || '',
      allowJoin: lanAccess?.view().allowJoin !== false,
    };
    if (network?.snapshot?.state === 'Running' && sourceAddress) transports.tailscale = {
      protocol: 1,
      url: `http://${sourceAddress}:43127`,
      address: sourceAddress,
    };
    return Object.keys(transports).length ? transports : null;
  }
  function publishAll(update) {
    gateway?.publish(update);
    lanGateway?.publish(update);
  }
  async function stopTailscaleGateway() {
    if (!gateway) return;
    await gateway.stop({ shared: Boolean(lanGateway?.server) });
  }
  async function stopLanGateway(shared = true) {
    lanDiscovery?.stop();
    if (lanGateway?.server) await lanGateway.stop({ shared });
    lanRuntime = null;
  }
  async function startLanGateway() {
    if (closed || !lanAccess?.enabled()) return;
    const address = chooseLanAddress();
    if (!address) {
      lanRuntime = { error: 'No private IPv4 network is available' };
      return;
    }
    if (lanGateway?.server && lanRuntime?.address === address) return;
    await stopLanGateway(true);
    const identity = lanIdentity.get();
    try {
      await lanGateway.start(address, lanFirewall?.port ?? 0, {
        mode: 'lan',
        certificate: identity.certificate,
        privateKey: identity.privateKey,
      });
      const port = lanGateway.server.address().port;
      lanRuntime = { address, port, url: lanGateway.url };
      lanSignature = addressSignature();
      lanDiscovery.start({
        address,
        port,
        computerId: identity.computerId,
        fingerprint: identity.fingerprint,
        computerName: preferences().computerName || 'Camellia desktop',
        allowJoin: lanAccess.view().allowJoin,
      });
    } catch (error) {
      lanRuntime = { error: error.message };
      throw error;
    }
  }
  async function syncLanFirewall(prompt) {
    if (!lanFirewall) return;
    const enabled = lanAccess.enabled();
    try {
      if (await lanFirewall.configure(enabled, { prompt })) {
        lanFirewallStatus = '';
        return;
      }
    } catch (error) {
      log('LAN firewall configuration failed: ' + (error.code || error.name));
    }
    lanFirewallStatus = enabled ? 'authorization-required' : 'cleanup-required';
  }
  async function refreshLan() {
    if (closed) return;
    if (!lanAccess?.enabled()) { await stopLanGateway(true); return; }
    const address = chooseLanAddress();
    if (!address) {
      if (lanGateway?.server) await stopLanGateway(true);
      lanRuntime = { error: 'No private IPv4 network is available' };
      return;
    }
    if (lanGateway?.server && lanRuntime?.address === address) {
      lanDiscovery.update({
        address,
        port: lanRuntime.port,
        computerId: lanIdentity.peek().computerId,
        fingerprint: lanIdentity.peek().fingerprint,
        computerName: preferences().computerName || 'Camellia desktop',
        allowJoin: lanAccess.view().allowJoin,
      });
      lanSignature = addressSignature();
      return;
    }
    await startLanGateway();
  }
  function scheduleLanMonitor() {
    clearInterval(lanMonitor);
    if (closed || !lanAccess?.enabled()) return;
    lanMonitor = setInterval(() => {
      if (closed || busy || !lanAccess?.enabled()
          || (lanGateway?.server && lanDiscovery.udp.socket && lanSignature === addressSignature())) return;
      busy = true;
      void refreshLan().catch(error => log('LAN access network check failed: ' + error.message))
        .finally(() => { busy = false; });
    }, 5000);
    lanMonitor.unref();
  }
  function hasTrustedDevices() {
    return Boolean(access?.devices.some(device => typeof device.id === 'string' && device.id
      && typeof device.tokenDigest === 'string' && /^[a-f0-9]{64}$/.test(device.tokenDigest)));
  }
  function startGuard() {
    if (!guard || !hasTrustedDevices()) return false;
    try { return guard.start(); }
    catch (error) { log('Mobile access guard: ' + error.message); return false; }
  }
  function syncGuard() {
    if (enabled && guard?.enabled() && hasTrustedDevices()) startGuard();
    else guard?.pause();
  }
  let lastFeishuPush = '';
  function publishFeishu(view) {
    if (!onFeishuState) return;
    // The channel reports every transition and every new binding. Skip updates
    // that would render identically in Settings; lastEventAt changes with each
    // message and is deliberately excluded so traffic cannot repaint the page.
    const key = JSON.stringify({ enabled: view.enabled, state: view.state, error: view.error,
      appId: view.appId, configured: view.configured, credentialError: view.credentialError,
      cardkit: view.cardkit, users: view.bindings?.users, bindCode: view.bindings?.bindCode });
    if (key === lastFeishuPush) return;
    lastFeishuPush = key;
    onFeishuState(view);
  }
  function initializeShared() {
    if (access && feishuCommands) return;
    access = new RemoteAccess({ file: path.join(dataDir, 'remote', 'devices.json'),
      onRevoke: id => { gateway?.revoke(id); lanGateway?.revoke(id); }, tailnetTrust });
    const commands = new RemoteCommands({ file: path.join(dataDir, 'remote', 'commands.json'), reader, access, queue: messageQueue, computerUse,
      managedRoot: dataDir,
      publish: () => { publishAll(); attachmentMaintenance?.markDirty(); } });
    feishuCommands = commands;
    if (!feishu) {
      feishu = new FeishuChannel({ dataDir, manager, access, commands, safeStorage,
        onChange: view => publishFeishu(view),
        preferences: () => ({
          feishuWorkspaceId: typeof preferences().feishuWorkspaceId === 'string' ? preferences().feishuWorkspaceId : null,
          feishuEngine: preferences().feishuEngine || 'dsh',
        }), log, verboseLog: trace });
      feishu.setInstance(randomBytes(16).toString('hex'));
    }
  }
  function initialize() {
    if (gateway) return;
    initializeShared();
    lanAccess = new LanAccess({ file: path.join(dataDir, 'remote', 'lan-access.json'), access, safeStorage, log });
    lanIdentity = new LanIdentity({ file: path.join(dataDir, 'remote', 'lan-identity.json'), log, computerId: lanAccess.computerId() });
    lanDiscovery = new LanDiscovery({ log });
    const commands = feishuCommands;
    const discussions = getDiscussions ? new (require('./discussions').RemoteDiscussions)({
      file: path.join(dataDir, 'remote', 'discussion-commands.json'), getService: getDiscussions, access,
      publish: () => { publishAll(); attachmentMaintenance?.markDirty(); } }) : null;
    gateway = new RemoteGateway({ access, reader, commands, apiRoutes, desktopRestart, discussions, accountUsage, computerUse,
      computerId: lanIdentity.peek().computerId, computerName: () => preferences().computerName || 'Camellia desktop',
      tailnetTrust, transportInfo });
    lanGateway = new RemoteGateway({ access, reader, commands, apiRoutes, desktopRestart, discussions, accountUsage, computerUse,
      computerId: lanIdentity.peek().computerId, computerName: () => preferences().computerName || 'Camellia desktop',
      tailnetTrust, transportInfo, lanAccess });
    try { network = networkFactory({ onFailure: () => {
      if (closed || !enabled) return;
      recovering = stopTailscaleGateway();
      retryAt = Date.now() + retryDelay;
      scheduleMonitor();
    }, hostname: () => preferences().tailscaleFollow === false ? null : tailscaleHostname(preferences().computerName) }); }
    // Do not drop the shared stores when only the embedded-network helper
    // failed to construct. The Feishu channel can keep working without
    // Tailscale, and a later retry reuses the same access/command objects.
    catch (error) { gateway = null; throw error; }
  }
  function state() {
    const view = access.view();
    return { ...preferences(), running: Boolean(gateway?.server), enabled, network: { ...network.snapshot },
      address: gateway?.url || null, ...view, workspaces: reader.workspaces(),
      lan: lanView(),
      tailnetTrust: tailnetTrust.view(),
      diagnosticsAvailable: typeof network.diagnosePeer === 'function',
      ...(guard ? { guard: guard.view() } : {}),
      ...(tailscaleView ? { tailscale: tailscaleView } : {}),
      ...(feishu ? { feishu: feishu.view() } : {}),
      devices: view.devices.map(device => ({ ...device, peerAddress: gateway.peerAddresses.get(device.id) || null })) };
  }
  async function refreshNetwork() {
    if (!enabled) return;
    if (hasTrustedDevices()) await guard?.ensureStarted();
    else guard?.pause();
    if (recovering) { await recovering; recovering = null; }
    if (Date.now() < retryAt) return;
    if (['Stopped', 'Error'].includes(network.snapshot.state)) {
      if (network.snapshot.state === 'Error' && network.child) {
        log('Mobile access is restarting the embedded network helper after a failure');
        await network.stop();
      }
      await network.start();
    }
    const status = await network.status();
    // The helper's stable node ID can differ from the management API ID.
    // Publish its address in the same update so status can resolve that node.
    setSourceDeviceId(status.deviceId, status.address);
    tailnetTrust.setIdentity({ userId: status.selfUserId, login: status.selfLoginName,
      displayName: status.selfDisplayName, tailnet: status.tailnet });
    if (!enabled || closed) return;
    if (status.state !== 'Running' || !status.address) {
      if (gateway.server) await stopTailscaleGateway();
      return;
    }
    if (gateway.server) {
      if (gateway.url === `http://${status.address}:43127`) return;
      await stopTailscaleGateway();
    }
    try {
      const token = randomBytes(32).toString('hex');
      await gateway.start('127.0.0.1', 0, { address: status.address, token });
      if (!enabled || closed) { await stopTailscaleGateway(); return; }
      await network.listen(`http://127.0.0.1:${gateway.server.address().port}`, token);
      if (!enabled || closed) { await network.stop(); await stopTailscaleGateway(); }
      else { retryDelay = 1000; retryAt = 0; }
    } catch (error) { await stopTailscaleGateway(); throw error; }
  }
  async function startAccess(interactive) {
    try {
      enabled = true;
      retryAt = 0;
      if (hasTrustedDevices()) startGuard();
      else guard?.pause();
      await network.start();
      if (closed || !enabled) { await network.stop(); return; }
      const status = await network.status();
      if (closed || !enabled) { await network.stop(); return; }
      if (interactive && status.state === 'NeedsLogin') await network.login();
      await refreshNetwork();
      scheduleMonitor();
    } catch (error) {
      await stopTailscaleGateway();
      retryAt = Date.now() + retryDelay;
      network.snapshot.state = 'Error';
      throw error;
    }
  }
  function scheduleMonitor() {
    clearTimeout(monitor);
    if (closed) return;
    monitor = setTimeout(async () => {
      if (enabled && !busy) {
        busy = true;
        try { await refreshNetwork(); }
        catch (error) {
          log('Mobile access network check failed: ' + error.message);
          await stopTailscaleGateway(); network.snapshot.state = 'Error';
          retryAt = Date.now() + retryDelay; retryDelay = Math.min(30_000, retryDelay * 2);
        }
        finally { busy = false; }
      }
      scheduleMonitor();
    }, enabled && !gateway?.server ? Math.max(250, retryAt - Date.now()) : 5000);
    monitor.unref();
  }
  async function restartNetwork(executable, activate) {
    if (closed) throw new Error('Camellia is closing');
    if (busy || diagnosing) throw new Error('Please wait for the current mobile access operation');
    if (typeof executable !== 'string' || !executable) throw new Error('Updated embedded network helper is missing');
    busy = true;
    clearTimeout(monitor);
    let previous;
    try {
      initialize();
      previous = network.executable || null;
      await stopTailscaleGateway();
      await network.stop();
      network.executable = executable;
      retryAt = 0;
      retryDelay = 1000;
      if (enabled) await startAccess(false);
      if (closed) throw new Error('Camellia is closing');
      return activate(state());
    } catch (error) {
      let rollbackError = null;
      try {
        await stopTailscaleGateway();
        await network?.stop();
        if (network) network.executable = previous || null;
        retryAt = 0;
        if (enabled && !closed && network) await startAccess(false);
      } catch (restoreError) { rollbackError = restoreError; }
      if (rollbackError) throw new Error(error.message + '; restoring the previous helper also failed: ' + rollbackError.message);
      throw error;
    } finally {
      busy = false;
      scheduleMonitor();
    }
  }
  return {
    setSourceDeviceId,
    async command(action, payload) {
      if (closed) return { ok: false, error: 'Camellia is closing' };
      if (action?.startsWith('feishu-')) {
        try {
          // Feishu does not require Tailscale or a LAN listener. Build only
          // the shared stores and command channel when the user opens its
          // settings page for the first time.
          initializeShared();
          if (action === 'feishu-state') {
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-verify') {
            return { ok: true, result: { ...feishu.view(), verification: await feishu.verify({ probeDirectChat: payload?.probeDirectChat === true }) } };
          }
          if (action === 'feishu-configure-menu') {
            return { ok: true, result: { ...await feishu.configureBotMenu({ openId: payload?.openId }), ...feishu.view() } };
          }
          if (action === 'feishu-save') {
            await feishu.configure(payload || {});
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-enable') {
            await feishu.enable();
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-disable') {
            await feishu.disable();
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-remove') {
            await feishu.remove();
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-bind-code') {
            const result = feishu.bindings.generateCode();
            return { ok: true, result: { ...result, ...feishu.view() } };
          }
          if (action === 'feishu-unbind') {
            if (typeof payload?.openId !== 'string') throw new Error('Feishu user is required');
            feishu.bindings.unbind(payload.openId);
            feishu.notify();
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-allow-group') {
            if (typeof payload?.openId !== 'string' || typeof payload?.chatId !== 'string')
              throw new Error('Feishu user and group are required');
            feishu.bindings.allowGroup({ openId: payload.openId, chatId: payload.chatId });
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-remove-group') {
            if (typeof payload?.openId !== 'string' || typeof payload?.chatId !== 'string')
              throw new Error('Feishu user and group are required');
            feishu.bindings.removeGroup({ openId: payload.openId, chatId: payload.chatId });
            return { ok: true, result: feishu.view() };
          }
          if (action === 'feishu-set-engine') {
            feishu.savePreferences({ engine: payload?.engine, workspaceId: payload?.workspaceId });
            return { ok: true, result: feishu.view() };
          }
          throw new Error('Unsupported Feishu action');
        } catch (error) { return { ok: false, error: error.message }; }
      }
      if (action === 'lan-open-mac-settings') {
        if (!macLanPermissions) return { ok: false, error: 'This action requires macOS' };
        try {
          await macLanPermissions.open(payload?.panel);
          return { ok: true };
        } catch (error) { return { ok: false, error: error.message }; }
      }
      if (['tailscale-status', 'tailscale-open-credentials', 'tailscale-save', 'tailscale-remove', 'tailscale-apply-peer-relay', 'tailscale-rename-device'].includes(action)) {
        try {
          if (action !== 'tailscale-open-credentials') ++tailscaleRevision;
          let result;
          if (action === 'tailscale-status') result = await tailscale.status({ sourceDeviceId, sourceAddress, force: true });
          else if (action === 'tailscale-open-credentials') { await tailscale.openCredentials(); result = { opened: true }; }
          else if (action === 'tailscale-save') result = await tailscale.verifyAndSave(payload, { sourceDeviceId, sourceAddress });
          else if (action === 'tailscale-apply-peer-relay') {
            // A stale renderer may still send only `enabled` while the selected
            // relay is known from the cached view. Resolve it here rather than
            // rejecting with "Choose a valid relay device".
            const relay = payload?.enabled && !payload?.deviceId
              ? (tailscaleView?.devices || []).find(device => device.relayGranted) : null;
            result = await tailscale.applyPeerRelay({ ...payload,
              ...(relay ? { deviceId: relay.id } : {}), sourceDeviceId, sourceAddress });
          }
          else if (action === 'tailscale-rename-device') result = await tailscale.renameDevice({ ...payload, sourceDeviceId, sourceAddress });
          else { tailscale.remove(); result = { configured: false, state: 'unconfigured', changedAcl: false }; }
          if (action !== 'tailscale-open-credentials') ++tailscaleRevision;
          if (action === 'tailscale-apply-peer-relay' || action === 'tailscale-rename-device') {
            if (result.state === 'connected') {
              tailscaleView = { ...result, applied: true };
              if (tailscale.statusCache?.clientId) tailscale.statusCache = { ...tailscale.statusCache,
                expiresAt: Date.now() + 60_000, view: tailscaleView };
            } else tailscaleView = result;
          } else if (action !== 'tailscale-open-credentials') {
            // status() can return an error view after a temporary network
            // failure. Preserve a successful verification during its cache
            // window so the settings summary does not flicker.
            if (!(action === 'tailscale-status' && result.state === 'error' && tailscaleView?.state === 'connected'
                && tailscale.statusCache?.expiresAt > Date.now())) tailscaleView = result;
          }
          return { ok: true, result };
        } catch (error) { return { ok: false, error: error.message }; }
      }
      if (['lan-state', 'lan-enable', 'lan-disable', 'lan-set-pin', 'lan-allow-join'].includes(action)) {
        if (busy) return { ok: false, error: 'Please wait for the current operation' };
        busy = true;
        try {
          initialize();
          if (action === 'lan-enable') {
            lanAccess.setEnabled(true);
            lanAccess.ensurePin();
            await refreshLan();
            await syncLanFirewall(true);
            scheduleLanMonitor();
          } else if (action === 'lan-disable') {
            lanAccess.setEnabled(false);
            await stopLanGateway(true);
            await syncLanFirewall(true);
            scheduleLanMonitor();
          } else if (action === 'lan-set-pin') {
            lanAccess.setPin(payload?.pin);
            if (lanAccess.enabled()) await refreshLan();
          } else if (action === 'lan-allow-join') {
            lanAccess.setAllowJoin(payload?.allowJoin === true);
            if (lanGateway?.server) {
              lanDiscovery.update({
                ...lanRuntime,
                computerId: lanIdentity.peek().computerId,
                fingerprint: lanIdentity.peek().fingerprint,
                computerName: preferences().computerName || 'Camellia desktop',
                allowJoin: lanAccess.view().allowJoin,
              });
            }
          }
          return { ok: true, result: state() };
        } catch (error) {
          log('LAN access ' + action + ' failed: ' + error.message);
          return { ok: false, error: error.message };
        } finally {
          busy = false;
          scheduleLanMonitor();
        }
      }
      if (action === 'diagnose') {
        if (diagnosing) return { ok: false, error: 'A connection probe is already running' };
        diagnosing = true;
        try {
          if (!enabled || !gateway?.server || network?.snapshot.state !== 'Running') throw new Error('Enable mobile access first');
          const device = access.devices.find(device => device.id === payload?.id);
          if (!device) throw new Error('Invalid device');
          const address = gateway.peerAddresses.get(device.id);
          if (!address) throw new Error('Open this computer on the phone first');
          if (typeof network.diagnosePeer !== 'function') throw new Error('Network diagnostics are unavailable');
          const result = await network.diagnosePeer(address);
          if (closed || !enabled || !gateway.server || !access.devices.some(item => item.id === device.id)
              || gateway.peerAddresses.get(device.id) !== address) throw new Error('The device connection changed; run diagnostics again');
          return { ok: true, result };
        } catch (error) { return { ok: false, error: error.message }; }
        finally { diagnosing = false; }
      }
      if (busy && (action === 'stop' || action === 'logout')) {
        enabled = false; retryAt = 0;
        guard?.pause();
        await stopTailscaleGateway();
        try { if (action === 'logout') await network?.logout(); }
        finally { await network?.stop(); }
        return { ok: true, result: state() };
      }
      if (busy) return action === 'state' && network ? { ok: true, result: state() } : { ok: false, error: 'Please wait for the current operation' };
      busy = true;
      try {
        initialize();
        let result;
        if (action === 'state') {
          // State is the read-only control surface. A failed helper start,
          // listener bind or status read must still be observable so Settings
          // can show why access is offline and offer a retry.
          try { await refreshNetwork(); }
          catch (error) {
            log('Mobile access state refresh failed: ' + error.message);
            result = { ...state(), refreshError: error.message, refreshFailed: true };
            return { ok: true, result };
          }
          result = state();
        }
        else if (action === 'start') { await startAccess(true); result = state(); }
        else if (action === 'login') { if (!enabled) throw new Error('Enable mobile access first'); await network.login(); result = state(); }
        else if (action === 'open-login') { if (!enabled) throw new Error('Enable mobile access first'); await network.openLogin(); result = state(); }
        else if (action === 'stop' || action === 'logout') {
          enabled = false;
          guard?.pause();
          await stopTailscaleGateway();
          try { if (action === 'logout') await network.logout(); }
          finally { await network.stop(); }
          result = state();
        } else if (action === 'invite' || action === 'scope') {
          if (action === 'invite' && !gateway.server) throw new Error('Enable remote access first');
          const options = { allWorkspaces: true, includeUnassigned: true };
          if (action === 'scope') { access.setScope(payload?.id, [], options); result = state(); }
          else result = { ...access.invite([], { ...options, computerName: preferences().computerName }), address: gateway.url };
        } else if (action === 'tailnet-trust') {
          tailnetTrust.update(payload || {});
          result = state();
        } else if (action === 'set-name') {
          const requested = typeof payload?.name === 'string' ? payload.name.trim() : '';
          if (!requested || requested.length > 80) throw new Error('Enter a name of 1–80 characters');
          const savedName = setComputerName(requested);
          if (typeof payload?.tailscaleFollow === 'boolean') {
            saveTailscaleFollow(payload.tailscaleFollow);
          }
          // Re-read after the preference write so the new choice applies to
          // this rename rather than only to the next startup.
          const follow = typeof payload?.tailscaleFollow === 'boolean' ? payload.tailscaleFollow
            : preferences().tailscaleFollow !== false;
          if (lanGateway?.server && lanRuntime) {
            lanDiscovery.update({
              ...lanRuntime,
              computerId: lanIdentity.peek().computerId,
              fingerprint: lanIdentity.peek().fingerprint,
              computerName: savedName,
              allowJoin: lanAccess.view().allowJoin,
            });
          }
          // The embedded node always receives the OS-safe form of the name;
          // the management API accepts the display name when it is already a
          // valid DNS label and otherwise reports that control-plane sync was
          // skipped. The local name is never rolled back after a sync failure.
          const hostname = follow ? tailscaleHostname(requested) : null;
          let networkSync = { synced: false, reason: 'not-running' };
          if (hostname && network?.child) {
            try { networkSync = { synced: true, ...(await network.setHostname(hostname)) }; }
            catch (error) { networkSync = { synced: false, reason: 'error', error: error.message }; }
          }
          let tailscaleSync = follow ? { synced: false, reason: 'invalid-name' } : { synced: false, reason: 'not-following' };
          if (follow && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(savedName)) {
            try { tailscaleSync = await tailscale.renameCurrentDevice({ name: savedName, sourceDeviceId, sourceAddress }); }
            catch (error) { tailscaleSync = { synced: false, reason: 'error', error: error.message }; }
            if (tailscaleSync.synced) tailscale.statusCache = null;
          }
          result = { ...state(), computerName: savedName, tailscaleSync, embeddedNetworkSync: networkSync };
        } else if (action === 'rename') {
          access.remark(payload?.id, payload?.name); result = state();
        } else if (action === 'clear-remark') {
          access.remark(payload?.id, ''); result = state();
        } else if (action === 'approve') {
          const request = access.pending.get(payload?.id);
          if (!request || (!request.allWorkspaces && request.workspaceIds.some(id => !reader.workspaces().some(workspace => workspace.id === id)))) throw new Error('The workspace selection is no longer available');
          access.approve(payload.id); syncGuard(); result = state();
        } else if (action === 'reject') { access.reject(payload?.id); result = state(); }
        else if (action === 'revoke') { access.revoke(payload?.id); syncGuard(); result = state(); }
        else if (action === 'guard-enable') {
          if (!guard) throw new Error('Background guard is unavailable');
          if (!enabled) throw new Error('Enable mobile access first');
          if (!hasTrustedDevices()) throw new Error('Pair a trusted device first');
          guard.enable();
          result = state();
        } else if (action === 'guard-disable') {
          if (!guard) throw new Error('Background guard is unavailable');
          guard.disable();
          result = state();
        }
        else throw new Error('Unsupported remote-access action');
        return { ok: true, result };
      } catch (error) {
        if (enabled && network && ['state', 'start'].includes(action)) {
          log(`Mobile access ${action} failed: ` + error.message);
          retryAt = Date.now() + retryDelay; retryDelay = Math.min(30_000, retryDelay * 2);
          network.snapshot.state = 'Error';
        }
        return { ok: false, error: error.message };
      }
      finally { busy = false; scheduleMonitor(); }
    },
    async startTrustedDevices() {
      if (startupChecked || closed) return;
      startupChecked = true;
      // Feishu is independent from Tailscale and LAN. Start it here even when
      // no phone is paired; the old placement after the trusted-device check
      // silently skipped it on a desktop that only used a chat channel.
      try {
        initializeShared();
        if (feishu) void feishu.startIfEnabled().catch(error => log('Feishu auto-start failed: ' + error.message));
      } catch (error) { log('Feishu initialization failed: ' + error.message); }
      if (busy || enabled) return;
      busy = true;
      let firewallCheck;
      try {
        initialize();
        if (lanAccess?.enabled()) {
          await refreshLan().catch(error => log('LAN access auto-start failed: ' + error.message));
          scheduleLanMonitor();
        }
        if (lanFirewall) firewallCheck = syncLanFirewall(false);
        if (!hasTrustedDevices()) { guard?.pause(); return; }
        await startAccess(false);
      } finally {
        if (firewallCheck) await firewallCheck;
        busy = false;
        scheduleMonitor();
      }
    },
    updateHostname: async hostname => network?.setHostname(hostname),
    restartNetwork,
    attachmentReferences,
    attachmentRevision: () => attachmentMaintenance?.version ?? 0,
    attachmentsChanged() { attachmentMaintenance?.markDirty(); },
    maintainAttachments(cleanup, log, isBlocked = () => false) {
      if (attachmentMaintenance || closed) return;
      const { StorageCleanup } = require('../storage-cleanup');
      const { AttachmentMaintenance } = require('../attachment-maintenance');
      // An independent cleaner preserves a user's manual preview while an idle
      // pass checks the same reference sources and active upload leases.
      const maintenanceBlocked = () => closed || busy || isBlocked() || cleanup.running || cleanup.isActive() || attachmentReferences().active;
      const backgroundCleanup = new StorageCleanup({ ...cleanup, onProgress: null,
        isActive: maintenanceBlocked,
        references: async () => {
          const saved = await cleanup.references(), remote = attachmentReferences();
          return { references: [saved, remote.references], active: Boolean(saved?.active || remote.active) };
        } });
      attachmentMaintenance = new AttachmentMaintenance({ log, cleanup: backgroundCleanup, sweep: () => backgroundCleanup.sweepRetention(),
        isActive: maintenanceBlocked });
    },
    publish(update) {
      reader.observeCompaction(update); publishAll(update);
      try { feishu?.onEvent?.(update); }
      catch (error) { log('Feishu event dispatch failed: ' + error.message); }
      if (!update || update.type?.startsWith('conversation:')) attachmentMaintenance?.markDirty();
    },
    async close() {
      closed = true; enabled = false; clearTimeout(monitor); clearInterval(lanMonitor);
      await feishu?.close();
      guard?.pause();
      await attachmentMaintenance?.close();
      try { await network?.stop(); }
      finally {
        try { await stopTailscaleGateway(); }
        finally { await stopLanGateway(false); }
      }
    },
  };
}

module.exports = { createRemoteService };
