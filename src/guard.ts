// Who may use Feed. The server listens on 127.0.0.1 only; in production
// `tailscale serve` passes it the requests from the tailnet, with the
// Tailscale login of the person whose device sent them (for devices owned by
// a user, not tagged ones). Each request must:
//
// - name Feed's public host (or localhost with --dev): stops DNS rebinding,
//   where another website reaches the server under its own name;
// - come from the owner's Tailscale login (not checked with --dev);
// - for a change (anything but GET and HEAD), come from Feed's own page:
//   the Origin header names Feed, and Sec-Fetch-Site, when sent, says
//   same-origin. Another website open in the browser cannot change anything.

export interface GuardOptions {
  publicOrigin: string; // scheme://host[:port]
  owner: string | null;
  dev: boolean;
  port: number; // the port on 127.0.0.1, for localhost with --dev
}

export interface RequestFacts {
  method: string;
  host: string | undefined;
  origin: string | undefined;
  secFetchSite: string | undefined;
  login: string | undefined; // Tailscale-User-Login
}

export class Guard {
  readonly hosts: Set<string>;
  readonly origins: Set<string>;
  readonly options: GuardOptions;

  constructor(options: GuardOptions) {
    this.options = options;
    const publicUrl = new URL(options.publicOrigin);
    this.hosts = new Set([publicUrl.host.toLowerCase()]);
    this.origins = new Set([publicUrl.origin]);
    if (options.dev) {
      for (const host of [`localhost:${options.port}`, `127.0.0.1:${options.port}`]) {
        this.hosts.add(host);
        this.origins.add(`http://${host}`);
      }
    }
  }

  /** Why a request is refused, or null when it may go on. */
  refuse({ method, host, origin, secFetchSite, login }: RequestFacts): string | null {
    if (!host || !this.hosts.has(host.toLowerCase())) return 'Unknown host';
    if (!this.options.dev && (!login || login !== this.options.owner)) return 'Only the owner can use Feed (Tailscale login)';
    const write = method !== 'GET' && method !== 'HEAD';
    if ((origin !== undefined || write) && (origin === undefined || !this.origins.has(origin))) return 'Unknown origin';
    if (write && secFetchSite !== undefined && secFetchSite !== 'same-origin') return 'Cross-site request';
    return null;
  }
}
