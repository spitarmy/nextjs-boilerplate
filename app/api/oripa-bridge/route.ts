import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { detectWebEntities } from "../../../lib/googleVision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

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

interface ParsedCard {
  nameJa: string;
  cardNumber: string;
  rarity: string;
  gameCode: string;
  setHint?: string;
  conditionHint?: string;
  quantity: number;
}

interface ParsedQuote {
  shopCode: string | null;
  shopNameJa: string;
  priceType: "buyback" | "sell" | "sold_comp" | "overseas_market";
  priceJpy: number;
  sourceUrl: string;
  notes?: string;
}

function extractResponseText(apiJson: Record<string, unknown>): string {
  if (typeof apiJson.output_text === "string" && apiJson.output_text.trim()) {
    return apiJson.output_text;
  }
  const outputs = Array.isArray(apiJson.output) ? apiJson.output : [];
  const chunks: string[] = [];
  for (const item of outputs) {
    if (!item || typeof item !== "object") continue;
    const content = (item as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
        chunks.push(String((part as Record<string, unknown>).text));
      }
    }
  }
  return chunks.join("\n").trim();
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  const fenced = raw.match(/```json\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callOpenAiCardAppraisal(params: {
  dataUrl?: string;
  mode: "single" | "multi";
  lensHint?: string;
  cardNameJa?: string;
  cardNumber?: string;
  rarity?: string;
}): Promise<{ cards: ParsedCard[]; quotes: ParsedQuote[]; authenticityNoteJa?: string } | null> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) return null;

  const isMulti = params.mode === "multi";
  const isPriceOnly = !params.dataUrl && Boolean(params.cardNameJa);

  const instruction = isMulti
    ? [
        "あなたは日本のトレーディングカード複数枚一括認識エンジンです。",
        "1枚の写真に並べられた全カード（ノーマル/C/U/R含む）を正確に読み取り、JSONのみを返してください。",
        "架空の価格を創作しないでください。gameCodeは pokemon / onepiece / dragonball / yugioh / duelmasters / weiss / unionarena / hololive / mtg / other から選択。",
        '返却JSON形式: {"cards":[{"nameJa":"カード名","cardNumber":"型番(不明ならN/A)","rarity":"C","gameCode":"pokemon","quantity":1}],"quotes":[],"authenticityNoteJa":"AI単独で真贋断定は行いません"}',
      ].join("\n")
    : isPriceOnly
      ? [
          "あなたは日本のトレーディングカード買取価格調査エンジンです。",
          "web_searchツールを使い、指定カードの実在する日本のカードショップ（ふるいち・古本市場、カードラッシュ、晴れる屋2、カードラボ、フルコンプ、ドラゴンスター、遊々亭、トレカキャンプ、カーナベル、トレコロ等）の公開買取価格を調査してください。",
          "厳守ルール：",
          "1. 検索結果に実在した価格とhttps URLのみを出力し、推測や架空価格は絶対に出力しない（見つからなければquotesは空配列）。",
          "2. 買取価格(buyback)と販売価格(sell)・メルカリ実売(sold_comp)を絶対に混同しない。",
          '3. 返却はJSONのみ: {"cards":[],"quotes":[{"shopNameJa":"店舗名","priceType":"buyback","priceJpy":12000,"sourceUrl":"https://...","notes":"美品買取表"}]}',
        ].join("\n")
      : [
          "あなたは日本のトレーディングカード鑑定＋リアルタイム買取価格調査エンジンです。",
          "画像とGoogleレンズ逆引きヒントからカード名・カード番号・レアリティ・ゲーム種別を特定した上で、web_searchツールを使って日本の実在カードショップ（ふるいち・古本市場、カードラッシュ、晴れる屋2、カードラボ、フルコンプ、ドラゴンスター、遊々亭、トレカキャンプ、カーナベル、トレコロ等）の最新買取価格を調査してください。",
          "厳守ルール：",
          "1. 検索結果に実在した価格とhttps URLのみをquotesに出力し、推測や架空価格は絶対に出力しない（見つからなければ空配列）。",
          "2. 買取価格(buyback)と販売価格(sell)・メルカリ実売(sold_comp)を絶対に混同しない。",
          "3. gameCodeは pokemon / onepiece / dragonball / yugioh / duelmasters / weiss / unionarena / hololive / mtg / other から選択。",
          '4. 返却はJSONのみ: {"cards":[{"nameJa":"カード名","cardNumber":"型番","rarity":"SAR","gameCode":"pokemon","setHint":"収録名","conditionHint":"視認できる傷・白欠け所見","quantity":1}],"quotes":[{"shopNameJa":"店舗名","priceType":"buyback","priceJpy":12000,"sourceUrl":"https://...","notes":"美品買取表"}],"authenticityNoteJa":"AI単独で真贋は断定しません"}',
        ].join("\n");

  const content: Array<Record<string, unknown>> = [{ type: "input_text", text: instruction }];
  if (params.lensHint) {
    content.push({
      type: "input_text",
      text: `【Googleレンズ逆引きヒント（最優先で参照）】\n${params.lensHint}`,
    });
  }
  if (params.cardNameJa) {
    content.push({
      type: "input_text",
      text: `【調査対象カード】カード名: ${params.cardNameJa} / 型番: ${params.cardNumber || "不明"} / レアリティ: ${params.rarity || "不明"}`,
    });
  }
  if (params.dataUrl) {
    content.push({
      type: "input_image",
      image_url: params.dataUrl,
      detail: "high",
    });
  }

  const reqBody: Record<string, unknown> = {
    model: "gpt-4.1-mini",
    temperature: 0.1,
    max_output_tokens: 1800,
    input: [{ role: "user", content }],
  };

  // 単枚査定・価格調査モードはOpenAI公式Web検索を有効化して最新ショップ買取価格を取得
  if (!isMulti) {
    reqBody.tools = [{ type: "web_search_preview", search_context_size: "medium" }];
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);

  try {
    const res = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify(reqBody),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as Record<string, unknown>;
    const rawText = extractResponseText(json);
    const parsed = extractJsonObject(rawText);
    if (!parsed) return null;

    const cards: ParsedCard[] = [];
    if (Array.isArray(parsed.cards)) {
      for (const item of parsed.cards) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        const nameJa = String(r.nameJa ?? "").trim();
        if (!nameJa) continue;
        cards.push({
          nameJa,
          cardNumber: String(r.cardNumber ?? "N/A").trim() || "N/A",
          rarity: String(r.rarity ?? "C").trim() || "C",
          gameCode: String(r.gameCode ?? "pokemon").trim().toLowerCase(),
          setHint: r.setHint ? String(r.setHint) : undefined,
          conditionHint: r.conditionHint ? String(r.conditionHint) : undefined,
          quantity: Math.max(1, Math.round(Number(r.quantity ?? 1))),
        });
      }
    }

    const quotes: ParsedQuote[] = [];
    if (Array.isArray(parsed.quotes)) {
      for (const item of parsed.quotes) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        const shopNameJa = String(r.shopNameJa ?? "").trim();
        const priceJpy = Math.round(Number(r.priceJpy ?? 0));
        const sourceUrl = String(r.sourceUrl ?? "").trim();
        // 根拠URL（https://）が無い創作価格は一切通さない
        if (!shopNameJa || !Number.isInteger(priceJpy) || priceJpy <= 0 || !sourceUrl.startsWith("https://")) {
          continue;
        }
        const pt = String(r.priceType ?? "buyback");
        const priceType: ParsedQuote["priceType"] =
          pt === "sell" || pt === "sold_comp" || pt === "overseas_market" ? pt : "buyback";
        quotes.push({
          shopCode: null,
          shopNameJa,
          priceType,
          priceJpy,
          sourceUrl,
          notes: r.notes ? String(r.notes) : "カンテノWeb検索確認済",
        });
      }
    }

    return {
      cards,
      quotes,
      authenticityNoteJa: parsed.authenticityNoteJa ? String(parsed.authenticityNoteJa) : undefined,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * ORIPA CLUB（オリパ部）専用ブリッジエンドポイント
 * - 既存のカンテノ本番機能（/api/assess, /assess 等）には一切影響しない独立ルート
 * - カンテノ内蔵の Googleレンズ逆引き（Vision）＋ OpenAI Web検索買取査定 を1回の呼出で実行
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
      return NextResponse.json({ ok: false, error: "認証トークンが一致しません。" }, { status: 401 });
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

  const mode: "single" | "multi" = body.mode === "multi" ? "multi" : "single";
  const cardNameJa = typeof body.cardNameJa === "string" ? body.cardNameJa.trim() : "";
  const cardNumber = typeof body.cardNumber === "string" ? body.cardNumber.trim() : "";
  const rarity = typeof body.rarity === "string" ? body.rarity.trim() : "";

  let dataUrl = typeof body.imageDataUrl === "string" ? body.imageDataUrl.trim() : "";
  if (!dataUrl && typeof body.imageBase64 === "string" && body.imageBase64.trim()) {
    const mime = typeof body.mimeType === "string" && body.mimeType.startsWith("image/")
      ? body.mimeType
      : "image/jpeg";
    dataUrl = `data:${mime};base64,${body.imageBase64.trim()}`;
  }

  if (!dataUrl && !cardNameJa) {
    return NextResponse.json(
      { ok: false, error: "画像データ（8MB以下）またはカード名が必要です。" },
      { status: 400 }
    );
  }
  if (dataUrl && dataUrl.length > 8 * 1024 * 1024) {
    return NextResponse.json({ ok: false, error: "画像サイズは8MB以下にしてください。" }, { status: 400 });
  }

  try {
    // 1. 画像がある場合はまずカンテノのGoogleレンズ逆引きを実行
    const lens = dataUrl ? await detectWebEntities(dataUrl) : null;

    // 2. カンテノのOpenAI（Web検索付き）でカード識別＆リアルタイム買取価格照会
    const ai = await callOpenAiCardAppraisal({
      dataUrl: dataUrl || undefined,
      mode,
      lensHint: lens?.summaryHint,
      cardNameJa: cardNameJa || undefined,
      cardNumber: cardNumber || undefined,
      rarity: rarity || undefined,
    });

    const cards: ParsedCard[] =
      ai && ai.cards.length > 0
        ? ai.cards
        : lens?.bestGuessTitle
          ? [{ nameJa: lens.bestGuessTitle, cardNumber: "N/A", rarity: "C", gameCode: "pokemon", quantity: 1 }]
          : [];

    const quotes: ParsedQuote[] = ai?.quotes ?? [];

    const summaryParts: string[] = [];
    if (cards.length > 0) {
      summaryParts.push(
        mode === "multi"
          ? `1枚の写真から ${cards.length}種のカードを認識`
          : `「${cards[0].nameJa}」を特定`
      );
    }
    if (quotes.length > 0) {
      summaryParts.push(`確認済み買取・相場 ${quotes.length}件を取得`);
    }

    return NextResponse.json({
      ok: true,
      provider: "kanteno",
      googleLens: lens
        ? {
            bestGuessTitle: lens.bestGuessTitle,
            webEntities: lens.webEntities,
            matchedPageTitles: lens.matchedPageTitles,
            matchedPages: [],
            ocrSnippet: null,
            detectedCardNumberHint: null,
            summaryHint: lens.summaryHint,
          }
        : null,
      cards,
      quotes,
      authenticityNoteJa:
        ai?.authenticityNoteJa ?? "AI単独での真贋断定は行いません。高額カードは必ず専門店で確認してください。",
      noticeJa:
        summaryParts.length > 0
          ? `カンテノ（Googleレンズ＋Web検索査定）で${summaryParts.join("・")}しました。`
          : "カンテノ査定を完了しました（一致買取価格が見つからなかったため未確認としています）。",
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "カンテノ連携処理中にエラーが発生しました。";
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
