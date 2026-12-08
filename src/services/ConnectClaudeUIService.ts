import type { MeshEditorAppHost } from './MeshEditorAppHost';
import type { RelayPermissions, RemoteRelayService } from './RemoteRelayService';

const PERMS: Array<[keyof RelayPermissions, string]> = [
  ['read', 'Inspect scene & screenshots'],
  ['create', 'Create objects'],
  ['modify', 'Modify / animate / undo'],
  ['delete', 'Delete objects'],
  ['export', 'Export files'],
];

/** "Connect Claude" panel: pairing, verified status, permissions, emergency stop, live log. */
export class ConnectClaudeUIService {
  private root: HTMLElement | null = null;
  private unsub: (() => void) | null = null;
  private showUrl = false;
  private tick: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly app: MeshEditorAppHost, private readonly relay: RemoteRelayService) {}

  public init(): void {
    const host = document.getElementById('menuToolsPlugins') || document.getElementById('menuFilePlugins');
    if (!host || document.getElementById('btnConnectClaude')) return;
    const btn = document.createElement('button');
    btn.id = 'btnConnectClaude';
    btn.className = 'dropdown-item';
    btn.type = 'button';
    btn.textContent = 'Connect Claude';
    btn.addEventListener('click', () => this.toggle());
    host.appendChild(btn);
    const divider = document.getElementById('menuToolsPluginsDivider');
    if (divider && host.id === 'menuToolsPlugins') divider.style.display = '';
  }

  public toggle(): void {
    if (this.root) return this.close();
    this.open();
  }

  private open(): void {
    const el = document.createElement('div');
    el.id = 'dialog-connect-claude';
    el.className = 'floating-dialog connect-claude-dialog';
    el.innerHTML = `
      <div class="dialog-header">
        <span class="dialog-title">Connect Claude</span>
        <div class="dialog-actions"><button class="dialog-btn btn-close" title="Close" aria-label="Close">&times;</button></div>
      </div>
      <div class="dialog-body cc-body">
        <div class="cc-row"><span class="cc-badge" id="ccBadge">Not paired</span><span class="cc-detail" id="ccDetail"></span></div>
        <div class="cc-busy" id="ccBusy" hidden></div>
        <label class="tool-label">Remote MCP URL</label>
        <div class="cc-row">
          <input class="tool-input" id="ccUrl" readonly spellcheck="false" />
          <button class="tool-action-btn" id="ccShow" type="button">Show</button>
          <button class="tool-action-btn" id="ccCopy" type="button">Copy</button>
        </div>
        <p class="tool-sublabel">The URL contains a private key. Anyone with it can control this editor session until you disconnect.</p>
        <div class="cc-row">
          <button class="tool-action-btn tool-btn-primary" id="ccPair" type="button">Pair this editor</button>
          <button class="tool-action-btn" id="ccDisconnect" type="button">Disconnect</button>
        </div>
        <button class="tool-action-btn cc-stop" id="ccStop" type="button">Emergency stop</button>
        <label class="tool-label">Pairing code (for OAuth clients)</label>
        <div class="cc-row"><input class="tool-input" id="ccCode" readonly placeholder="Not generated" /><button class="tool-action-btn" id="ccMakeCode" type="button">New code</button></div>
        <p class="tool-sublabel">Clients that support OAuth (Claude Code, ChatGPT, Cursor, VS Code, Gemini CLI, Codex...) ask for this code on an approval page. Use the connector URL above only for clients without OAuth.</p>
        <label class="tool-label">Connected clients</label>
        <div id="ccClients" class="tool-sublabel"></div>
        <label class="tool-label">Permissions (all clients)</label>
        <div id="ccPerms"></div>
        <details><summary class="tool-label">Available MCP tools</summary><div class="tool-sublabel" id="ccTools"></div></details>
        <label class="tool-label">Live activity</label>
        <div class="cc-log" id="ccLog" role="log" aria-live="polite"></div>
        <details><summary class="tool-label">How to connect</summary>
          <ol class="tool-sublabel">
            <li>Tap Pair this editor, then Copy.</li>
            <li>In Claude: Settings &gt; Connectors &gt; Add custom connector. Paste the URL, leave OAuth fields empty.</li>
            <li>Keep this tab open in the foreground. Status must say Connected (verified).</li>
          </ol>
        </details>
      </div>`;
    document.body.appendChild(el);
    this.root = el;
    el.querySelector('.btn-close')!.addEventListener('click', () => this.close());
    (el.querySelector('#ccPair') as HTMLElement).onclick = () => void this.relay.pair();
    (el.querySelector('#ccDisconnect') as HTMLElement).onclick = () => void this.relay.disconnect();
    (el.querySelector('#ccMakeCode') as HTMLElement).onclick = () => void this.relay.createPairCode();
    (el.querySelector('#ccStop') as HTMLElement).onclick = () => void this.relay.setStopped(!this.relay.stopped);
    (el.querySelector('#ccShow') as HTMLElement).onclick = () => {
      this.showUrl = !this.showUrl;
      this.render();
    };
    (el.querySelector('#ccCopy') as HTMLElement).onclick = async () => {
      if (!this.relay.mcpUrl) return;
      try {
        await navigator.clipboard.writeText(this.relay.mcpUrl);
        this.app.showToast?.('MCP URL copied', 'success');
      } catch {
        this.showUrl = true;
        this.render();
        (el.querySelector('#ccUrl') as HTMLInputElement).select();
      }
    };
    this.unsub = this.relay.onChange(() => this.render());
    void this.relay.refreshClients();
    this.tick = setInterval(() => {
      this.render();
      void this.relay.refreshClients();
    }, 5000); // re-evaluate time-based verification
    this.render();
  }

  private close(): void {
    this.unsub?.();
    this.unsub = null;
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    this.root?.remove();
    this.root = null;
  }

  private render(): void {
    const el = this.root;
    if (!el) return;
    const r = this.relay;
    const verified = r.isVerified();
    const badge = el.querySelector('#ccBadge') as HTMLElement;
    const labels: Record<string, string> = { unpaired: 'Not paired', pairing: 'Pairing...', connecting: 'Verifying...', online: verified ? 'Connected (verified)' : 'Checking...', offline: 'Offline', expired: 'Session expired', error: 'Error' };
    badge.textContent = labels[r.status] || r.status;
    badge.dataset.state = r.status === 'online' && verified ? 'ok' : r.status === 'offline' || r.status === 'expired' || r.status === 'error' ? 'bad' : 'idle';
    (el.querySelector('#ccDetail') as HTMLElement).textContent = r.statusDetail;
    const busy = el.querySelector('#ccBusy') as HTMLElement;
    busy.hidden = !r.busy;
    busy.textContent = r.busy ? `Claude is running: ${r.busy}` : '';
    const url = el.querySelector('#ccUrl') as HTMLInputElement;
    url.type = this.showUrl ? 'text' : 'password';
    url.value = r.mcpUrl;
    (el.querySelector('#ccShow') as HTMLElement).textContent = this.showUrl ? 'Hide' : 'Show';
    (el.querySelector('#ccPair') as HTMLElement).textContent = r.mcpUrl ? 'Re-pair (new URL)' : 'Pair this editor';
    const stop = el.querySelector('#ccStop') as HTMLElement;
    stop.textContent = r.stopped ? 'Resume editing' : 'Emergency stop';
    stop.dataset.active = String(r.stopped);
    (el.querySelector('#ccCode') as HTMLInputElement).value = r.pairCode && Date.now() < r.pairCodeExpiresAt ? r.pairCode : '';
    const cl = el.querySelector('#ccClients') as HTMLElement;
    const sig = JSON.stringify([r.clients, r.leaseHolder]);
    if (cl.dataset.sig !== sig) {
      cl.dataset.sig = sig;
      cl.textContent = r.clients.length ? '' : 'No OAuth clients connected.';
      for (const c of r.clients) {
        const box = document.createElement('div');
        box.className = 'cc-client';
        const head = document.createElement('div');
        head.className = 'cc-row';
        const nm = document.createElement('b');
        nm.textContent = c.name + (r.leaseHolder === c.name ? ' (editing)' : '');
        const rv = document.createElement('button');
        rv.className = 'tool-action-btn';
        rv.type = 'button';
        rv.textContent = 'Revoke';
        rv.onclick = () => void r.revokeClient(c.id);
        head.append(nm, rv);
        box.appendChild(head);
        for (const [k] of PERMS) {
          const lab = document.createElement('label');
          lab.className = 'cc-perm';
          const inp = document.createElement('input');
          inp.type = 'checkbox';
          inp.checked = c.permissions[k] !== false;
          inp.onchange = () => void r.setClientPermission(c.id, k, inp.checked);
          lab.append(inp, ` ${k}`);
          box.appendChild(lab);
        }
        cl.appendChild(box);
      }
    }
    const perms = el.querySelector('#ccPerms') as HTMLElement;
    if (!perms.childElementCount) {
      for (const [key, label] of PERMS) {
        const row = document.createElement('label');
        row.className = 'cc-perm';
        row.innerHTML = `<input type="checkbox" data-perm="${key}" /> <span>${label}</span>`;
        row.querySelector('input')!.addEventListener('change', (e) => void r.setPermission(key, (e.target as HTMLInputElement).checked));
        perms.appendChild(row);
      }
    }
    perms.querySelectorAll<HTMLInputElement>('input[data-perm]').forEach((i) => (i.checked = r.permissions[i.dataset.perm as keyof RelayPermissions] !== false));
    (el.querySelector('#ccTools') as HTMLElement).textContent = r.tools.length ? r.tools.join(', ') : 'Registered after pairing.';
    const log = el.querySelector('#ccLog') as HTMLElement;
    log.textContent = '';
    for (const e of r.log.slice(-40)) {
      const line = document.createElement('div');
      line.dataset.level = e.level;
      line.textContent = `${new Date(e.t).toLocaleTimeString()}  ${e.text}`;
      log.appendChild(line);
    }
    log.scrollTop = log.scrollHeight;
  }

  public dispose(): void {
    this.close();
  }
}
