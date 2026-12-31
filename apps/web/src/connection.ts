import type { OrbitClient } from "@orbit/client-sdk/browser";

type Status = "Connecting…" | "Connected" | "Offline · messages queue locally" |
  "Reconnecting…" | "Opened in another tab";

export class RelayConnection {
  private connected = false;
  private connecting = false;
  private stopped = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushing = false;

  public constructor(private readonly client: OrbitClient, private readonly show: (state: Status) => void) {}

  public refresh(): void {
    if (this.stopped) return;
    if (!navigator.onLine) {
      this.connected = false;
      clearTimeout(this.reconnectTimer);
      clearTimeout(this.flushTimer);
      this.reconnectTimer = undefined;
      this.flushTimer = undefined;
      this.client.disconnectOwner();
      this.show("Offline · messages queue locally");
      return;
    }
    if (this.connected || this.connecting) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.connecting = true;
    this.show(this.attempts === 0 ? "Connecting…" : "Reconnecting…");
    void this.client.connectOwner().then(() => {
      if (this.stopped || !navigator.onLine) {
        this.client.disconnectOwner();
        return;
      }
      this.connected = true;
      this.attempts = 0;
      this.show("Connected");
      this.flushNow();
    }).catch(() => {
      this.scheduleReconnect();
    }).finally(() => {
      this.connecting = false;
    });
  }

  public ownerClosed(code: number): void {
    if (this.stopped) return;
    this.connected = false;
    if (code === 4001) {
      this.stop();
      this.show("Opened in another tab");
      return;
    }
    this.scheduleReconnect();
  }

  public flushNow(): void {
    if (!this.connected || this.flushing || this.stopped || !navigator.onLine) return;
    clearTimeout(this.flushTimer);
    this.flushing = true;
    void this.client.flushOutbox().catch(() => undefined).finally(() => {
      this.flushing = false;
      if (this.connected && !this.stopped && this.client.outbox.size() > 0) {
        this.flushTimer = setTimeout(() => { this.flushNow(); }, 750);
      }
    });
  }

  public stop(): void {
    this.stopped = true;
    this.connected = false;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.flushTimer);
    this.client.disconnectOwner();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    if (!navigator.onLine) {
      this.show("Offline · messages queue locally");
      return;
    }
    this.show("Reconnecting…");
    const backoff = Math.min(10_000, 500 * 2 ** Math.min(this.attempts, 5));
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.refresh();
    }, backoff);
  }
}
