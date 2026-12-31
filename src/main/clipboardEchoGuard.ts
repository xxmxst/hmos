/** Some OEMs notify asynchronously after scrcpy's isSettingClipboard guard has cleared. */
export class ClipboardEchoGuard {
  private pending: Array<{ text: string; until: number }> = [];

  remember(text: string): () => void {
    this.expire();
    // Only suppress the first immediate matching echo, never all future copies of this text.
    const entry = { text, until: Date.now() + 1000 };
    this.pending = this.pending.filter(item => item.text !== text);
    this.pending.push(entry);
    if (this.pending.length > 16) this.pending.shift();
    return () => { this.pending = this.pending.filter(item => item !== entry); };
  }

  accept(text: string): boolean {
    this.expire();
    const index = this.pending.findIndex(item => item.text === text);
    if (index < 0) return true;
    this.pending.splice(index, 1);
    return false;
  }

  clear(): void { this.pending = []; }
  private expire(): void { this.pending = this.pending.filter(item => item.until > Date.now()); }
}
