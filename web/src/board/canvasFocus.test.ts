import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { returnLostFocusToCanvas } from "./canvasFocus";

const q = <T extends HTMLElement>(selector: string) => {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`${selector} が無い`);
  return el;
};

describe("returnLostFocusToCanvas", () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="frame"><div class="excalidraw-container" tabindex="0"></div></div>
      <button type="button">保存</button>
      <input />`;
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("焦点がどこにも無ければ、キャンバスの枠へ戻す", () => {
    expect(document.activeElement).toBe(document.body);
    returnLostFocusToCanvas(q(".frame"));
    expect(document.activeElement).toBe(q(".excalidraw-container"));
  });

  it("押せなくなったボタンに残っているときも戻す", () => {
    const button = q<HTMLButtonElement>("button");
    button.focus();
    button.disabled = true;
    returnLostFocusToCanvas(q(".frame"));
    expect(document.activeElement).toBe(q(".excalidraw-container"));
  });

  // 切れると: 保存を待つあいだに書き始めた欄から焦点を奪い、続きの文字が
  // キャンバスのショートカットになる。
  it("ほかの部品へ移っていたら奪わない", () => {
    q("input").focus();
    returnLostFocusToCanvas(q(".frame"));
    expect(document.activeElement).toBe(q("input"));
  });

  // 確認を断ると、ボタンは押せるまま残る。
  it("押せるボタンに残っていたら動かさない", () => {
    q("button").focus();
    returnLostFocusToCanvas(q(".frame"));
    expect(document.activeElement).toBe(q("button"));
  });
});
