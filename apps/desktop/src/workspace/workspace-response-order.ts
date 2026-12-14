export class WorkspaceResponseOrder {
  private generation = 0;
  private activeWrite: number | null = null;

  beginRead(): number {
    return ++this.generation;
  }

  canPublishRead(token: number): boolean {
    return this.activeWrite === null && token === this.generation;
  }

  beginWrite(): number | null {
    if (this.activeWrite !== null) return null;
    this.activeWrite = ++this.generation;
    return this.activeWrite;
  }

  endWrite(token: number): void {
    if (token !== this.activeWrite) return;
    this.activeWrite = null;
    this.generation++;
  }

  invalidateReads(): void {
    this.generation++;
  }
}
