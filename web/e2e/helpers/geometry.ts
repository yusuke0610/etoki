import { expect, type Locator } from "@playwright/test";

/** 2 つの要素の矩形が重なっていないこと。 */
export async function expectApart(a: Locator, b: Locator): Promise<void> {
  const [boxA, boxB] = await Promise.all([a.boundingBox(), b.boundingBox()]);
  if (boxA === null || boxB === null) throw new Error("見えていない要素は比べられない");
  const overlap =
    boxA.x < boxB.x + boxB.width &&
    boxB.x < boxA.x + boxA.width &&
    boxA.y < boxB.y + boxB.height &&
    boxB.y < boxA.y + boxA.height;
  expect(overlap, `${JSON.stringify(boxA)} と ${JSON.stringify(boxB)} が重なる`).toBe(
    false,
  );
}
