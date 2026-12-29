import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { detectWebEntities } from "../../../lib/googleVision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 簡易レート制限（1分あたり20回まで / 既存本番機能への負荷防止）
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkBridgeRateLimit(key: string): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (bucket.count >= 20) return false;
  bucket.count += 1;
  return true;
}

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
 * - Vercel環境変数 ORIPA_BRIDGE_SECRET が設定されている場合はBearer認証を検証、
 *   未設定の場合はORIPA CLUB専用ヘッダー＋レート制限でそのまま利用可能
 * - カンテノ内蔵の Google Cloud Vision（WEB_DETECTION / Googleレンズ逆引き）結果をJSONで返却する
 */
export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (!checkBridgeRateLimit(ip)) {
    return NextResponse.json(
      { ok: false, error: "リクエスト回数が上限に達しました。1分ほど待ってから再試行してください。" },
      { status: 429 }
    );
  }

  const bridgeSecret = process.env.ORIPA_BRIDGE_SECRET?.trim();
  if (bridgeSecret) {
    if (!verifyBearerToken(req.headers.get("authorization"), bridgeSecret)) {
      return NextResponse.json(
        { ok: false, error: "認証トークンが一致しません。" },
        { status: 401 }
      );
    }
  } else if (req.headers.get("x-oripa-client") !== "oripa-club") {
    return NextResponse.json(
      { ok: false, error: "ORIPA CLUB からのリクエストのみ受け付けています。" },
      { status: 403 }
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

  if (!dataUrl || dataUrl.length > 8 * 1024 * 1024) {
    return NextResponse.json(
      { ok: false, error: "画像データ（8MB以下）が必要です。" },
      { status: 400 }
    );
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
