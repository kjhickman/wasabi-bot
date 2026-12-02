export class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static opened: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  sent: { op: number; d: unknown }[] = [];
  closedWith: number | undefined;
  readonly url: string;

  static get latest() {
    return FakeSocket.opened.at(-1)!;
  }

  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.opened.push(this);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  close(code: number) {
    this.closedWith = code;
    this.readyState = FakeSocket.CLOSING;
  }

  receive(packet: object) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(packet) }));
  }

  closeFromServer(code: number) {
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new CloseEvent('close', { code }));
  }

  dieSilently() {
    this.readyState = FakeSocket.CLOSED;
  }
}
