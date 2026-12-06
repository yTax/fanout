export interface FanoutEvent {
  seq: number;
  taskId: string | null;
  type: string;
  payload: Record<string, unknown>;
  ts: number;
}

export type Listener = (event: FanoutEvent) => void;

export class EventBus {
  private listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: FanoutEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        // A broken subscriber (e.g. a closed SSE stream) must not stop delivery to the rest.
        console.error(`fanout: event listener failed on ${event.type}:`, err);
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}
