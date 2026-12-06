import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractActive1103Text } from "../src/cards.js";

describe("extractActive1103Text", () => {
  it("extracts the active 1103 section across all four standard dual-text locales", () => {
    const cases: [string, string, string][] = [
      [
        "zh-CN",
        "【1103 生效效果（勘误前）】\r\n1103 旧效果正文。\r\n------------------------------\r\n【2016.12.17 勘误后（本环境不适用）】\r\n现代勘误正文。",
        "1103 旧效果正文。",
      ],
      [
        "ja-JP",
        "【1103環境適用テキスト（エラッタ前）】\n旧テキスト。\n------------------------------\n【2016.12.17 エラッタ後（本環境非適用）】\n現代テキスト。",
        "旧テキスト。",
      ],
      [
        "en-US",
        "[1103 Active Text (Pre-Errata)]\nPre-errata text.\n------------------------------\n[Post-Errata 2016.12.17 (Not Active in 1103)]\nModern text.",
        "Pre-errata text.",
      ],
      [
        "ko-KR",
        "【1103 적용 텍스트(에라타 전)】\n구 텍스트.\n------------------------------\n【2016.12.17 에라타 후(본 환경 미적용)】\n현대 텍스트.",
        "구 텍스트.",
      ],
    ];
    for (const [locale, raw, expected] of cases) {
      assert.equal(extractActive1103Text(raw), expected, locale);
    }
  });

  it("handles legacy Chinese dual-text descriptions", () => {
    const legacy = "原始文本：\n旧效果第一行\n旧效果第二行\n2016.04.01更改后：\n新效果";
    assert.equal(extractActive1103Text(legacy), "旧效果第一行\n旧效果第二行");
  });

  it("passes normal single-section cards through unchanged (except stripping CR)", () => {
    const plain = "Normal card effect.\r\nSecond line.";
    assert.equal(extractActive1103Text(plain), "Normal card effect.\nSecond line.");
  });
});
