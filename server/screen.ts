/**
 * What a terminal shows after a CLI's output, for CLIs that only have a terminal interface. It follows
 * the cursor and erase sequences those CLIs use and drops colors. Lines that scroll off are kept.
 */
export class Screen {
  private lines: string[][] = [];
  /** Index in `lines` of the visible screen's first row. */
  private top = 0;
  private row = 0;
  private column = 0;
  private rest = "";
  private saved: { lines: string[][]; top: number; row: number; column: number } | null = null;

  constructor(
    private readonly columns: number,
    private readonly rows: number,
  ) {}

  text(): string[] {
    return this.lines.map((line) => line.join("").trimEnd());
  }

  write(chunk: string): void {
    const data = this.rest + chunk;
    this.rest = "";
    let index = 0;
    while (index < data.length) {
      const char = data[index] as string;
      if (char === "\u001b") {
        const length = this.escape(data, index);
        if (length === 0) {
          this.rest = data.slice(index);
          return;
        }
        index += length;
        continue;
      }
      if (char === "\n") this.lineFeed();
      else if (char === "\r") this.column = 0;
      else if (char === "\b") this.column = Math.max(0, this.column - 1);
      else if (char === "\t") this.column = Math.min(this.columns - 1, (Math.floor(this.column / 8) + 1) * 8);
      else if (char >= " " && char !== "\u007f") {
        const point = String.fromCodePoint(data.codePointAt(index) as number);
        this.put(point);
        index += point.length;
        continue;
      }
      index += 1;
    }
  }

  /** The length of the sequence at `start`, or 0 when it isn't complete yet. */
  private escape(data: string, start: number): number {
    const kind = data[start + 1];
    if (kind === undefined) return 0;
    if (kind === "[") {
      let end = start + 2;
      while (end < data.length && !(data[end] as string).match(/[@-~]/)) end += 1;
      if (end >= data.length) return 0;
      this.control(data.slice(start + 2, end), data[end] as string);
      return end - start + 1;
    }
    if (kind === "]" || kind === "P" || kind === "_" || kind === "^") {
      const bell = data.indexOf("\u0007", start);
      const string = data.indexOf("\u001b\\", start + 2);
      if (bell === -1 && string === -1) return 0;
      if (string === -1 || (bell !== -1 && bell < string)) return bell - start + 1;
      return string - start + 2;
    }
    if (kind === "(" || kind === ")") return data[start + 2] === undefined ? 0 : 3;
    if (kind === "M") this.row = Math.max(0, this.row - 1);
    return 2;
  }

  private control(parameters: string, final: string): void {
    if (/^[?]/.test(parameters)) {
      if (/^\?(?:1049|1047|47)$/.test(parameters)) this.alternate(final === "h");
      return;
    }
    if (/^[<=>]/.test(parameters)) return;
    const values = parameters.split(";").map((value) => Number.parseInt(value, 10) || 0);
    const count = Math.max(1, values[0] ?? 0);
    const line = this.line();
    switch (final) {
      case "A":
        this.row = Math.max(0, this.row - count);
        return;
      case "B":
        this.row = Math.min(this.rows - 1, this.row + count);
        return;
      case "C":
        this.column = Math.min(this.columns - 1, this.column + count);
        return;
      case "D":
        this.column = Math.max(0, this.column - count);
        return;
      case "E":
        this.row = Math.min(this.rows - 1, this.row + count);
        this.column = 0;
        return;
      case "F":
        this.row = Math.max(0, this.row - count);
        this.column = 0;
        return;
      case "G":
        this.column = Math.min(this.columns, count) - 1;
        return;
      case "d":
        this.row = Math.min(this.rows, count) - 1;
        return;
      case "H":
      case "f":
        this.row = Math.min(this.rows, count) - 1;
        this.column = Math.min(this.columns, Math.max(1, values[1] ?? 0)) - 1;
        return;
      case "K":
        if (values[0] === 0) line.length = Math.min(line.length, this.column);
        else if (values[0] === 1) this.blank(line, 0, this.column + 1);
        else line.length = 0;
        return;
      case "X":
        this.blank(line, this.column, this.column + count);
        return;
      case "P":
        line.splice(this.column, count);
        return;
      case "@":
        while (line.length < this.column) line.push(" ");
        line.splice(this.column, 0, ...new Array<string>(count).fill(" "));
        line.length = Math.min(line.length, this.columns);
        return;
      case "J":
        if (values[0] === 0) {
          line.length = Math.min(line.length, this.column);
          this.lines.length = this.top + this.row + 1;
        } else if (values[0] === 2) {
          this.lines.length = this.top;
        } else if (values[0] === 3) {
          this.lines.splice(0, this.top);
          this.top = 0;
        }
        return;
      case "L":
        this.lines.splice(this.top + this.row, 0, ...Array.from({ length: count }, () => []));
        this.lines.length = Math.min(this.lines.length, this.top + this.rows);
        return;
      case "M":
        this.lines.splice(this.top + this.row, count);
        return;
    }
  }

  private alternate(enter: boolean): void {
    if (enter && !this.saved) {
      this.saved = { lines: this.lines, top: this.top, row: this.row, column: this.column };
      this.lines = [];
      this.top = 0;
      this.row = 0;
      this.column = 0;
    } else if (!enter && this.saved) {
      ({ lines: this.lines, top: this.top, row: this.row, column: this.column } = this.saved);
      this.saved = null;
    }
  }

  private line(): string[] {
    const index = this.top + this.row;
    while (this.lines.length <= index) this.lines.push([]);
    return this.lines[index] as string[];
  }

  private lineFeed(): void {
    if (this.row < this.rows - 1) this.row += 1;
    else this.top += 1;
    this.line();
  }

  private put(char: string): void {
    // Joins the character before it.
    if (/^[\u0300-\u036f\u200d\ufe0e\ufe0f]$/.test(char)) return;
    if (this.column >= this.columns) {
      this.column = 0;
      this.lineFeed();
    }
    const line = this.line();
    while (line.length < this.column) line.push(" ");
    line[this.column] = char;
    this.column += 1;
  }

  private blank(line: string[], from: number, to: number): void {
    for (let index = from; index < Math.min(to, line.length); index += 1) line[index] = " ";
  }
}
