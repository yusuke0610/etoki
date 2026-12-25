/**
 * 焦点が行き場を失っていたら、キャンバスの枠へ戻す（#616）。
 *
 * 「保存」は押すと押せなくなり、保存できると消えるので、焦点が body に落ちる。
 * そのままだと描くショートカット（R など）がキャンバスに届かず、保存するたびに
 * キャンバスを押し直すことになる。戻す先は、開いた直後と同じ枠（`BoardCanvas` の
 * `autoFocus`）。
 *
 * **どこかに焦点があれば触らない。** 保存を待つあいだに、注釈の詳細や名前の欄へ
 * 移っていることがある。
 */
export function returnLostFocusToCanvas(frame: HTMLElement | null): void {
  const active = document.activeElement;
  const lost =
    active === null ||
    active === document.body ||
    // 押せなくなったばかりのボタンは、描き直しが済むまで焦点を持ったままに見える。
    (active instanceof HTMLButtonElement && active.disabled);
  if (!lost) return;
  frame?.querySelector<HTMLElement>(".excalidraw-container")?.focus();
}
