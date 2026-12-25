import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

/** ここで使う部分だけの形。 */
export type LoadingScene = {
  getAppState: () => { isLoading: boolean };
  onChange: ExcalidrawImperativeAPI["onChange"];
};

/**
 * 渡したシーンがキャンバスに載るまで待つ。
 *
 * Excalidraw の API は、シーン（`initialData`）を載せるより先に渡ってくる。その
 * あいだに要素を読むと、空のキャンバスを「絵が無い」と読む。
 *
 * **載ったかは `isLoading` で見て、時間では待たない。** Excalidraw は載せ終える
 * まで `onChange` を呼ばないので、最初の知らせがそのまま載った印になる。
 */
export async function sceneLoaded(api: LoadingScene): Promise<void> {
  if (!api.getAppState().isLoading) return;
  await new Promise<void>((resolve) => {
    const stop = api.onChange(() => {
      stop();
      resolve();
    });
  });
}
