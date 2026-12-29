import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { detectWebEntities } from "../../../lib/googleVision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function verifyBearerToken(authHeader: string | null, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice(7).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedSecret, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * ORIPA CLUB（オリパ部）専用ブリッジエンドポイント
 * - 既存のカンテノ本番機能（/api/assess, /assess 等）には一切影響しない独立ルート
 * - Vercel環境変数 ORIPA_BRIDGE_SECRET による Bearer トークン認証が必須（未設定時は503で安全に拒否）
 * - カンテノ内蔵の Google Cloud Vision（WEB_DETECTION / Googleレンズ逆引き）結果をJSONで返却する
 */
export async function POST(req: NextRequest) {
  const bridgeSecret = process.env.ORIPA_BRIDGE_SECRET?.trim();
  if (!bridgeSecret) {
    return NextResponse.json(
      { ok: false, error: "ORIPA_BRIDGE_SECRET がカンテノ側（Vercel環境変数）に設定されていません。" },
      { status: 503 }
    );
  }

  if (!verifyBearerToken(req.headers.get("authorization"), bridgeSecret)) {
    return NextResponse.json(
      { ok: false, error: "認証トークンが一致しません。" },
      { status: 401 }
    );
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) {
    return NextResponse.json({ ok: false, error: "JSON形式のリクエストを送ってください。" }, { status: 400 });
  }

  let dataUrl = typeof body.imageDataUrl === "string" ? body.imageDataUrl.trim() : "";
  if (!dataUrl && typeof body.imageBase64 === "string" && body.imageBase64.trim()) {
    const mime = typeof body.mimeType === "string" && body.mimeType.startsWith("image/")
      ? body.mimeType
      : "image/jpeg";
    dataUrl = `data:${mime};base64,${body.imageBase64.trim()}`;
  }

  if (!dataUrl) {
    return NextResponse.json({ ok: false, error: "画像データ（imageDataUrl または imageBase64）が必要です。" }, { status: 400 });
  }

  try {
    const lens = await detectWebEntities(dataUrl);
    if (!lens) {
      return NextResponse.json({
        ok: true,
        provider: "kanteno",
        googleLens: null,
        cards: [],
        quotes: [],
        noticeJa: "カンテノのGoogleレンズ逆引きで一致候補が見つかりませんでした。",
      });
    }

    const cards = lens.bestGuessTitle
      ? [
          {
            nameJa: lens.bestGuessTitle,
            cardNumber: "N/A",
            rarity: "C",
            gameCode: "pokemon",
            quantity: 1,
          },
        ]
      : [];

    return NextResponse.json({
      ok: true,
      provider: "kanteno",
      googleLens: {
        bestGuessTitle: lens.bestGuessTitle,
        webEntities: lens.webEntities,
        matchedPageTitles: lens.matchedPageTitles,
        matchedPages: [],
        ocrSnippet: null,
        detectedCardNumberHint: null,
        summaryHint: lens.summaryHint,
      },
      cards,
      quotes: [],
      noticeJa: lens.bestGuessTitle
        ? `カンテノ（Googleレンズ逆引き）で「${lens.bestGuessTitle}」を特定しました。`
        : "カンテノ（Googleレンズ逆引き）の関連キーワードを取得しました。",
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "カンテノ連携処理中にエラーが発生しました。";
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
