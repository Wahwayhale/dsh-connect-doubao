/**
 * A registration belongs to the parent plugin and, for injected services,
 * also to a shorter-lived Cordis child. Roll back in reverse order on either
 * detach or setup failure. A failing disposer must not skip its neighbours.
 */
export class ResourceScope {
  private readonly releases = new Set<() => void>()
  private readonly controller = new AbortController()
  readonly signal = this.controller.signal

  constructor(private readonly onError: (error: unknown) => void) {}

  get disposed(): boolean { return this.signal.aborted }

  own(release: () => void): () => void {
    const once = () => {
      if (!this.releases.delete(once)) return
      try { release() } catch (error) { this.onError(error) }
    }
    this.releases.add(once)
    if (this.disposed) once()
    return once
  }

  /** Never retain a detached child until plugin unload. */
  mount(child: { effect?: (init: () => () => void) => void }, register: (scope: ResourceScope) => void): void {
    if (this.disposed) return
    const scope = new ResourceScope(this.onError)
    const detach = this.own(scope.dispose)
    try {
      register(scope)
      child.effect?.(() => detach)
    } catch (error) {
      detach()
      throw error
    }
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.controller.abort()
    for (const release of [...this.releases].reverse()) release()
  }
}
