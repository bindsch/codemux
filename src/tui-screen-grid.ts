/** A small terminal screen model: enough of the cursor and erase commands
 * to know what text ends up on each row. A TUI that streams a reply often
 * redraws only the cells that changed, so the word a reader sees on one row
 * arrives as separate pieces with cursor moves and spinner glyphs between
 * them; only the grid holds it whole. Colors, scroll regions and wide
 * characters are not modeled: every character takes one cell. */
export class TerminalGrid {
  private rows: string[][];
  private row = 0;
  private col = 0;
  /** Rows that scrolled off the top, oldest first, bounded. */
  private readonly scrolled: string[] = [];

  constructor(private readonly cols = 120, private readonly height = 40) {
    this.rows = this.blank();
  }

  private blank(): string[][] { return Array.from({ length: this.height }, () => []); }

  private put(char: string): void {
    if (this.col >= this.cols) { this.col = 0; this.lineFeed(); }
    const line = this.rows[this.row]!;
    while (line.length < this.col) line.push(" ");
    line[this.col] = char;
    this.col += 1;
  }

  private lineFeed(): void {
    if (this.row < this.height - 1) { this.row += 1; return; }
    this.scrolled.push(this.rows.shift()!.join(""));
    if (this.scrolled.length > 2_000) this.scrolled.shift();
    this.rows.push([]);
  }

  private csi(params: string, final: string): void {
    const numbers = params.replace(/^[?>=<]/, "").split(";").map((value) => Number.parseInt(value, 10));
    const first = (fallback: number) => Number.isFinite(numbers[0]) && numbers[0]! > 0 ? numbers[0]! : fallback;
    const clampRow = (value: number) => Math.max(0, Math.min(this.height - 1, value));
    const clampCol = (value: number) => Math.max(0, Math.min(this.cols - 1, value));
    if (/^[?>=<]/.test(params)) {
      // Entering or leaving the alternate screen starts from an empty one.
      if ((final === "h" || final === "l") && numbers.includes(1049)) { this.rows = this.blank(); this.row = 0; this.col = 0; }
      return;
    }
    switch (final) {
      case "H": case "f":
        this.row = clampRow(first(1) - 1);
        this.col = clampCol((Number.isFinite(numbers[1]) && numbers[1]! > 0 ? numbers[1]! : 1) - 1);
        break;
      case "A": this.row = clampRow(this.row - first(1)); break;
      case "B": this.row = clampRow(this.row + first(1)); break;
      case "C": this.col = clampCol(this.col + first(1)); break;
      case "D": this.col = clampCol(this.col - first(1)); break;
      case "E": this.row = clampRow(this.row + first(1)); this.col = 0; break;
      case "F": this.row = clampRow(this.row - first(1)); this.col = 0; break;
      case "G": this.col = clampCol(first(1) - 1); break;
      case "d": this.row = clampRow(first(1) - 1); break;
      case "J": {
        const mode = Number.isFinite(numbers[0]) ? numbers[0]! : 0;
        // Mode 3 erases the saved scrollback and keeps the visible screen (xterm's ED 3).
        if (mode === 3) { this.scrolled.length = 0; break; }
        if (mode === 2) { this.rows = this.blank(); break; }
        const line = this.rows[this.row]!;
        if (mode === 0) { line.length = Math.min(line.length, this.col); for (let r = this.row + 1; r < this.height; r++) this.rows[r] = []; }
        else { for (let c = 0; c <= this.col && c < line.length; c++) line[c] = " "; for (let r = 0; r < this.row; r++) this.rows[r] = []; }
        break;
      }
      case "K": {
        const mode = Number.isFinite(numbers[0]) ? numbers[0]! : 0;
        const line = this.rows[this.row]!;
        if (mode === 0) line.length = Math.min(line.length, this.col);
        else if (mode === 1) { for (let c = 0; c <= this.col && c < line.length; c++) line[c] = " "; }
        else this.rows[this.row] = [];
        break;
      }
      default: break;
    }
  }

  /** Applies terminal output. An escape sequence cut at the end is dropped;
   * callers pass the whole output so far, not chunks. That covers a string
   * sequence (OSC, DCS, SOS, PM, APC) with no terminator yet and a CSI with
   * no final byte yet: the pattern's third and fourth alternatives consume
   * them to the end, so their bytes are not drawn as text (review 15). */
  write(text: string): void {
    const pattern = /\x1b\[([0-?]*)[ -/]*([@-~])|\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\)|\x1b[\]PX^_][\s\S]*$|\x1b\[[0-?]*[ -/]*$|\x1b[ -/]*[0-~]|\x1b|([\s\S])/gu;
    for (const match of text.matchAll(pattern)) {
      if (match[2] !== undefined) { this.csi(match[1] ?? "", match[2]); continue; }
      const char = match[3];
      if (char === undefined) continue;
      if (char === "\r") this.col = 0;
      else if (char === "\n") this.lineFeed();
      else if (char === "\b") this.col = Math.max(0, this.col - 1);
      else if (char === "\t") this.col = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8);
      else if (char >= " " && char !== "\x7f") this.put(char);
    }
  }

  /** Every row, scrolled-off ones first, with trailing blanks removed. */
  lines(): string[] {
    return [...this.scrolled, ...this.rows.map((line) => line.join(""))].map((line) => line.trimEnd());
  }
}

/** The last part of `raw`, at most `max` characters, starting where the
 * screen model can start reading: at an escape character or after a line
 * feed. A plain `slice(-max)` can start inside an escape sequence, and the
 * sequence's remaining bytes would be drawn as text (review 15). The start
 * is the first such place at or after the cut. An ESC there is the start of
 * a sequence or the string terminator of the one that was cut, which draws
 * nothing. With no such place the kept part may all belong to one cut
 * sequence, so nothing is kept. */
export function trimTerminalOutput(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  const cut = raw.length - max;
  const escape = raw.indexOf("\x1b", cut);
  const lineFeed = raw.indexOf("\n", cut - 1);
  const starts = [escape, lineFeed < 0 ? -1 : lineFeed + 1].filter((index) => index >= 0);
  return starts.length === 0 ? "" : raw.slice(Math.min(...starts));
}

/** The rows of a terminal after `raw` was written to it. */
export function screenRows(raw: string, cols = 120, height = 40): string[] {
  const grid = new TerminalGrid(cols, height);
  grid.write(raw);
  return grid.lines();
}
