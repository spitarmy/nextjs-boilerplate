import { NextRequest, NextResponse } from "next/server";
import OpenAI from "openai";
import { supabaseAdmin } from "../../../lib/supabaseAdmin";
import { createSupabaseServerClient } from "../../../lib/supabaseServer";
import { checkRateLimit } from "../../../lib/rateLimit";
import { detectWebEntities } from "../../../lib/googleVision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60; // Vercel Pro: 最大60秒（Hobbyのデフォルト10秒では査定がタイムアウトする）

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || "dummy_for_build",
});

type ListingMode = "flea" | "auction";
type AssessMode = "normal" | "bundle";

// ===== ジャンル分類（案E: 2段階査定の Step 1 で使用） =====
type GenreCategory =
  | "brand_bag"
  | "jewelry"
  | "wamon"
  | "kinko_urushi"
  | "watch"
  | "toy"
  | "electronics"
  | "other";

// ===== ヒント値のサニタイズ（PostgRESTフィルタインジェクション防止） =====
function sanitizeForFilter(value: string): string {
  // PostgRESTのフィルタ構文で特殊な意味を持つ文字をエスケープ
  return value
    .replace(/[.,()"'\\]/g, "") // フィルタ構文の区切り文字を除去
    .replace(/\s+/g, " ")       // 連続空白を正規化
    .trim()
    .slice(0, 100);              // 長さ制限
}

// ===== プラン別上限 =====
type UserPlan = "light" | "pro";
const PLAN_LIMITS: Record<UserPlan, number | null> = {
  light: 100,   // ライト: 月100件
  pro: null,    // プロ: 無制限
};

function getPlanLimit(plan: UserPlan): number | null {
  // ★ プロプランは上限なし（null）。nullish合体で100が返らないよう厳密に判定
  if (plan === "pro") return null;
  return PLAN_LIMITS[plan] ?? 100;
}

function startOfMonthISO(d = new Date()): string {
  const dt = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
  return dt.toISOString();
}

// ===== タイトル用トークン化ヘルパー =====
function tokenizeForTitle(s: string): string[] {
  return s
    .split(/[\s　\/・,、()\[\]]+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

// ===== メルカリタイトル最適化ヘルパー =====
function buildMercariTitle(rawTitle: unknown, item_name: string | null, output_text: string): string {
  const baseName = (item_name ?? "").trim();
  const originalTitle = typeof rawTitle === "string" ? rawTitle.trim() : "";

  let base = baseName || originalTitle;
  if (!base) return "";

  const baseWords = tokenizeForTitle(base);
  const wordsInBase = new Set<string>(baseWords);

  const extraWords: string[] = [];
  const seen = new Set<string>();

  if (originalTitle) {
    const tokens: string[] = tokenizeForTitle(originalTitle);
    tokens.forEach((t: string) => {
      const key = t.trim();
      if (!key) return;
      if (wordsInBase.has(key)) return;
      if (base.includes(key)) return;
      if (seen.has(key)) return;
      seen.add(key);
      extraWords.push(key);
    });
  }

  const hints: string[] = [];
  if (/未使用|新品同様/.test(output_text) && !base.includes("未使用")) {
    hints.push("未使用に近い");
  } else if (/美品/.test(output_text) && !base.includes("美品")) {
    hints.push("美品");
  }

  const qtyMatch = output_text.match(/(\d+)\s*(本|枚|個|体|点)\s*セット?/);
  if (qtyMatch) {
    const phrase = `${qtyMatch[1]}${qtyMatch[2]}セット`;
    if (!base.includes(phrase) && !extraWords.includes(phrase)) {
      hints.push(phrase);
    }
  }

  let title = base;
  const tailParts: string[] = [];

  extraWords.forEach((w) => {
    if (!title.includes(w) && !tailParts.includes(w)) tailParts.push(w);
  });
  hints.forEach((h) => {
    if (!title.includes(h) && !tailParts.includes(h)) tailParts.push(h);
  });

  if (tailParts.length > 0) title = `${title} ${tailParts.join(" ")}`.trim();
  if (title.length > 40) title = title.slice(0, 40);
  return title;
}

// ===== ヤフオク想定：半角=0.5 / 全角=1 のカウント =====
function countYahooLike(str: string): number {
  let total = 0;
  for (const ch of str) {
    total += ch.charCodeAt(0) <= 0x007f ? 0.5 : 1;
  }
  return total;
}

function trimYahooLike(str: string, max: number): string {
  let total = 0;
  let out = "";
  for (const ch of str) {
    const w = ch.charCodeAt(0) <= 0x007f ? 0.5 : 1;
    if (total + w > max) break;
    out += ch;
    total += w;
  }
  return out.trim();
}

// ===== オークション用タイトル組み立て =====
function buildAuctionTitle(rawTitle: unknown, item_name: string | null, mercari_title: string, output_text: string): string {
  const original = typeof rawTitle === "string" ? rawTitle.trim() : "";
  let base = original || (item_name ?? "").trim() || mercari_title.trim();
  if (!base) return "";

  base = base
    .replace(/ヤフオク|Yahoo!?\s*オークション|Yahoo!?\s*Auction/gi, "")
    .replace(/メルカリ|Mercari/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  const hints: string[] = [];
  if (/未使用|新品同様/.test(output_text) && !base.includes("未使用")) {
    hints.push("未使用に近い");
  } else if (/美品/.test(output_text) && !base.includes("美品")) {
    hints.push("美品");
  }

  let title = base;
  if (hints.length) {
    const add = hints.filter((h) => !title.includes(h)).join(" ");
    if (add) title = `${title} ${add}`.trim();
  }

  if (countYahooLike(title) > 65) title = trimYahooLike(title, 65);
  return title;
}

// ===== レート制限向け: 遅延ヘルパー =====
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ===== OpenAI呼び出し（429/500/503時はリトライ、ただし残高不足は即座にスロー） =====
async function callOpenAIWithRetry(client: OpenAI, payload: any, maxRetries = 3): Promise<any> {
  let attempt = 0;
  const retryableStatuses = [429, 500, 502, 503];
  while (true) {
    try {
      return await client.responses.create(payload);
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status;
      const code = err?.code ?? err?.error?.code ?? "";
      const message = (err?.message ?? "").toLowerCase();

      // ★ 残高不足（insufficient_quota）はリトライしても絶対に成功しないため即座にスロー
      const isQuota = code === "insufficient_quota" || message.includes("quota");
      if (isQuota || !retryableStatuses.includes(status) || attempt >= maxRetries) {
        const errorCategory = categorizeOpenAIError(err);
        console.error(`[KANTENO_ERROR] category=${errorCategory} status=${status} code=${code} model=${payload.model} attempt=${attempt}`, err?.message);
        throw err;
      }
      attempt += 1;
      const waitMs = Math.min(2000 * Math.pow(2, attempt - 1), 10000); // 指数バックオフ（最大10秒）
      console.warn(`[KANTENO_RETRY] status=${status} attempt=${attempt}/${maxRetries} wait=${waitMs}ms model=${payload.model}`);
      await sleep(waitMs);
    }
  }
}

// ===== エラー分類 =====
function categorizeOpenAIError(err: any): string {
  const status = err?.status ?? err?.response?.status;
  const code = (err?.code ?? err?.error?.code ?? "").toLowerCase();
  const message = (err?.message ?? "").toLowerCase();

  if (code === "insufficient_quota" || message.includes("quota") || message.includes("billing")) {
    return "QUOTA_EXCEEDED";
  }
  if (status === 429) return "RATE_LIMIT";
  if (status === 500 || status === 502 || status === 503) return "OPENAI_SERVER_ERROR";
  if (status === 400) return "BAD_REQUEST";
  if (status === 401) return "AUTH_ERROR";
  if (message.includes("timeout") || message.includes("timed out")) return "TIMEOUT";
  if (message.includes("network") || message.includes("econnrefused")) return "NETWORK_ERROR";
  return "UNKNOWN";
}

// ===== ユーザー向けエラーメッセージ =====
function getUserFriendlyError(err: any): string {
  const category = categorizeOpenAIError(err);
  const rawMsg = err?.message ? ` (${err.message})` : "";
  switch (category) {
    case "QUOTA_EXCEEDED":
      return "AI側の利用残高（クレジット）が不足しています。OpenAIの請求・残高設定をご確認ください。";
    case "RATE_LIMIT":
      return "AI側の短時間リクエスト制限に達しています。1〜2分おいて再度お試しください。";
    case "OPENAI_SERVER_ERROR":
      return "AIサービスが一時的に利用できません。数分後に再度お試しください。";
    case "TIMEOUT":
      return "査定がタイムアウトしました。画像を減らすか、再度お試しください。";
    case "NETWORK_ERROR":
      return "ネットワークエラーが発生しました。インターネット接続を確認してください。";
    case "BAD_REQUEST":
      return `画像の形式やパラメータに問題がある可能性があります。${rawMsg}`;
    default:
      return `査定中にエラーが発生しました。しばらくしてから再度お試しください。${rawMsg}`;
  }
}

// ===== 案D: 月次利用数を集計（最適化版）=====
// Supabase RPC が使えない場合のフォールバックとして、
// select で SUM を使い JS ループを回避
async function getMonthlyUsageUnits(user_id: string | null): Promise<{ used: number; over: number }> {
  if (!user_id) return { used: 0, over: 0 };
  const from = startOfMonthISO();

  // 全件取得ではなく、必要な列だけ取得し集計
  const { data, error } = await supabaseAdmin
    .from("usage_events")
    .select("units,is_overage")
    .eq("user_id", user_id)
    .gte("created_at", from)
    .limit(5000);

  if (error) {
    console.error("usage_events select error", error);
    return { used: 0, over: 0 };
  }

  let used = 0;
  let over = 0;
  for (const r of data ?? []) {
    const u = Number(r.units ?? 0);
    used += u;
    if (r.is_overage) over += u;
  }
  return { used: Number(used.toFixed(1)), over: Number(over.toFixed(1)) };
}

// ===== ユーザーのプランを取得 =====
async function getUserPlan(user_id: string | null): Promise<UserPlan> {
  if (!user_id) return "light";
  try {
    const { data, error } = await supabaseAdmin
      .from("profiles")
      .select("plan")
      .eq("id", user_id)
      .maybeSingle();
    if (error || !data?.plan) return "light";
    return data.plan === "pro" ? "pro" : "light";
  } catch {
    return "light";
  }
}

// ===== usage_events を挿入 =====
async function insertUsageEvent(params: {
  user_id: string | null;
  units: number;
  assess_mode: AssessMode;
  listing_mode: ListingMode | null;
}) {
  const { user_id, units, assess_mode, listing_mode } = params;
  if (!user_id) return;

  await supabaseAdmin.from("usage_events").insert([
    { user_id, units, kind: "assess", assess_mode, listing_mode, is_overage: false },
  ]);
}

// ===== ユーザー設定（学習提供） =====
async function getUserAllowTraining(user_id: string | null): Promise<boolean> {
  if (!user_id) return false;
  try {
    const { data, error } = await supabaseAdmin
      .from("profiles")
      .select("allow_training")
      .eq("id", user_id)
      .maybeSingle();

    if (error) {
      console.error("profiles allow_training select error", error);
      return false;
    }
    return Boolean(data?.allow_training);
  } catch (e) {
    console.error("getUserAllowTraining exception", e);
    return false;
  }
}

// ===== 案E: Step 1 — ジャンル事前分類（gpt-4.1-mini で高速判定） =====
async function classifyGenre(
  client: OpenAI,
  images: string[],
  hints: UserHints | null
): Promise<GenreCategory> {
  try {
    const hintClues: string[] = [];
    if (hints?.known_title) hintClues.push(`商品名: ${hints.known_title}`);
    if (hints?.known_author) hintClues.push(`作者/ブランド: ${hints.known_author}`);
    if (hints?.known_model) hintClues.push(`型番: ${hints.known_model}`);
    if (hints?.known_material) hintClues.push(`素材: ${hints.known_material}`);
    if (hints?.known_signature) hintClues.push(`署名/刻印: ${hints.known_signature}`);
    if (hints?.known_seal) hintClues.push(`落款/印文: ${hints.known_seal}`);
    if (hints?.certificate_text) hintClues.push(`鑑定書: ${hints.certificate_text}`);
    if (hints?.notes) hintClues.push(`補足: ${hints.notes}`);

    const classifyPrompt = [
      "以下の画像の商品ジャンルを1つ選んでJSONで出力してください。",
      "選択肢: brand_bag, jewelry, wamon, kinko_urushi, watch, toy, electronics, other",
      "",
      "・brand_bag: ブランドバッグ・財布・革小物（CHANEL, LOUIS VUITTON, GUCCI, HERMES等）",
      "・jewelry: ジュエリー・貴金属・宝石（指輪, ネックレス, K18, Pt, ダイヤ等）",
      "・wamon: 和物（書画, 掛軸, 陶磁器, 茶道具, 着物, 刀剣, 箱書等）",
      "・kinko_urushi: 金工・漆器（鉄瓶, 銀瓶, 蒔絵, 棗等）",
      "・watch: 腕時計・懐中時計",
      "・toy: おもちゃ・ホビー・フィギュア",
      "・electronics: 家電・カメラ・オーディオ",
      "・other: 上記に当てはまらないもの",
      "",
      hintClues.length > 0 ? `【ユーザー入力のヒント】\n${hintClues.join("\n")}` : "",
      "",
      '出力形式: {"genre": "選択肢の1つ"}',
      "JSONのみ出力。説明文禁止。",
    ].filter(Boolean).join("\n");

    const content: any[] = [
      { type: "input_text", text: classifyPrompt },
      // 分類には1枚目だけで十分（速度重視）
      { type: "input_image", image_url: images[0] },
    ];

    // ★ モバイル対策: ジャンル分類は最大8秒でタイムアウトし、フォールバックへ進める
    const classifyPromise = callOpenAIWithRetry(client, {
      model: "gpt-4.1-mini",
      temperature: 0,
      max_output_tokens: 50,
      input: [{ role: "user", content }],
    });
    const classifyTimeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("classifyGenre timeout")), 8000)
    );
    const res: any = await Promise.race([classifyPromise, classifyTimeout]);

    const text = res.output?.[0]?.content?.[0]?.text ?? "";
    const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();

    try {
      const parsed = JSON.parse(cleaned);
      const genre = parsed.genre as string;
      const validGenres: GenreCategory[] = [
        "brand_bag", "jewelry", "wamon", "kinko_urushi",
        "watch", "toy", "electronics", "other",
      ];
      if (validGenres.includes(genre as GenreCategory)) {
        return genre as GenreCategory;
      }
    } catch {
      // パース失敗時は other にフォールバック
    }
  } catch (e) {
    console.error("ジャンル分類エラー（フォールバック: other）", e);
  }

  return "other";
}

// ===== 案E+G: ジャンル別リファレンス取得（Google Lens情報 + ブランドマスター統合版） =====
async function loadReferencesForGenre(
  genre: GenreCategory,
  hints: UserHints | null,
  googleLensInfo?: any | null
): Promise<string> {
  const blocks: string[] = [];

  try {
    // 総合検索キーワードの抽出（ユーザー入力 + Google画像検索結果）
    const searchTerms: string[] = [];
    if (hints?.known_author) searchTerms.push(hints.known_author);
    if (hints?.known_title) searchTerms.push(hints.known_title);
    if (hints?.known_model) searchTerms.push(hints.known_model);
    if (googleLensInfo?.bestGuessTitle) searchTerms.push(googleLensInfo.bestGuessTitle);
    if (Array.isArray(googleLensInfo?.matchedTitles)) {
      searchTerms.push(...googleLensInfo.matchedTitles.slice(0, 3));
    }
    const combinedSearchText = searchTerms.join(" ").toLowerCase();

    // 主要20ブランドのマッピング定義
    const MAJOR_BRAND_MAP = [
      { name: "Louis Vuitton", match: ["louis vuitton", "ヴィトン", "vuitton", "モノグラム", "ダミエ", "エピ", "スピーディ", "ネヴァーフル", "キーポル"] },
      { name: "CHANEL", match: ["chanel", "シャネル", "マトラッセ", "ココマーク", "カンボン", "キャビアスキン", "ボーイシャネル"] },
      { name: "HERMES", match: ["hermes", "エルメス", "バーキン", "ケリー", "ピコタン", "ボリード", "コンスタンス", "シェーヌダンクル"] },
      { name: "Rolex", match: ["rolex", "ロレックス", "サブマリーナー", "デイトナ", "デイトジャスト", "gmtマスター", "エクスプローラー"] },
      { name: "Cartier", match: ["cartier", "カルティエ", "ラブブレス", "ラブリング", "トリニティ", "タンク", "サントス", "ジュストアンクル"] },
      { name: "Gucci", match: ["gucci", "グッチ", "ggマーモント", "オフィディア", "シェリーライン", "ソーホー"] },
      { name: "PRADA", match: ["prada", "プラダ", "サフィアーノ", "テスート", "ポコノ", "三角プレート"] },
      { name: "CELINE", match: ["celine", "セリーヌ", "トリオンフ", "ラゲージ", "ベルトバッグ", "カバ"] },
      { name: "Dior", match: ["dior", "ディオール", "レディディオール", "カナージュ", "サドル", "ブックトート"] },
      { name: "Van Cleef & Arpels", match: ["van cleef", "ヴァンクリーフ", "アルハンブラ", "フリヴォル", "ペルレ"] },
      { name: "Tiffany & Co.", match: ["tiffany", "ティファニー", "tスマイル", "オープンハート", "ハードウェア"] },
      { name: "Chrome Hearts", match: ["chrome hearts", "クロムハーツ", "ダガー", "chクロス", "キーパー"] },
      { name: "Omega", match: ["omega", "オメガ", "スピードマスター", "シーマスター", "アクアテラ"] },
      { name: "Saint Laurent", match: ["saint laurent", "サンローラン", "ysl", "カサンドラ", "ルー"] },
      { name: "Bottega Veneta", match: ["bottega", "ボッテガ", "イントレチャート", "カセット", "ジョディ"] },
      { name: "LOEWE", match: ["loewe", "ロエベ", "パズル", "ハンモック", "アマソナ", "アナグラム"] },
      { name: "Balenciaga", match: ["balenciaga", "バレンシアガ", "エブリデイ", "カバス", "シティ"] },
      { name: "Fendi", match: ["fendi", "フェンディ", "バゲット", "ピーカブー", "ズッカ"] },
      { name: "Moncler", match: ["moncler", "モンクレール", "マヤ", "モンジュネーブル"] },
      { name: "Grand Seiko", match: ["grand seiko", "グランドセイコー", "スプリングドライブ"] },
    ];

    let identifiedBrand: string | null = null;
    for (const b of MAJOR_BRAND_MAP) {
      if (b.match.some((m) => combinedSearchText.includes(m))) {
        identifiedBrand = b.name;
        break;
      }
    }

    // 1. 主要ブランドプロ鑑定士マスター（brand_data_reference）の取得（最優先枠）
    if (identifiedBrand) {
      // 「全ライン共通鑑定基準」または詳細鑑定ルールを最優先取得
      const { data: masterRows } = await supabaseAdmin
        .from("brand_data_reference")
        .select("brand,model_or_line,font_rules,stamp_rules,hardware_rules,stitch_rules,common_fake_signs,quality_markers,notes")
        .ilike("brand", `%${identifiedBrand}%`)
        .order("model_or_line", { ascending: false }) // 「全ライン共通...」が先頭に来るように
        .limit(3);

      if (masterRows?.length) {
        blocks.push(
          "【★最重要★ 主要ブランド・プロ鑑定士真贋チェック基準（客前判定用）】\n" +
          masterRows.map((r: any) => [
            `【対象ブランド】${r.brand}（${r.model_or_line}）`,
            `・フォント・刻印基準: ${r.font_rules ?? "規定なし"}`,
            `・打刻・箔押し基準: ${r.stamp_rules ?? "規定なし"}`,
            `・金具・ビス・ZIP基準: ${r.hardware_rules ?? "規定なし"}`,
            `・縫製・ステッチ基準: ${r.stitch_rules ?? "規定なし"}`,
            `・偽物・基準外サイン: ${r.common_fake_signs ?? "規定なし"}`,
            `・プロ推奨チェックポイント: ${r.notes ?? "規定なし"}`,
          ].filter(Boolean).join("\n")).join("\n\n")
        );
      }
    }

    // 2. モデル別リファレンス（brand_data_reference_v2）の取得（真贋ポイント＋偽物パターンを全取得）
    if (genre === "brand_bag" || genre === "watch" || genre === "jewelry" || genre === "other" || identifiedBrand) {
      let query = supabaseAdmin
        .from("brand_data_reference_v2")
        .select("brand,line_name,model_name,material,authenticity_points,common_fake_patterns,mercari_price_low,mercari_price_high");

      const brandFilters: string[] = [];
      if (identifiedBrand) brandFilters.push(`brand.ilike.%${identifiedBrand}%`);
      if (hints?.known_model) brandFilters.push(`model_name.ilike.%${sanitizeForFilter(hints.known_model)}%`);
      if (hints?.known_author) brandFilters.push(`brand.ilike.%${sanitizeForFilter(hints.known_author)}%`);
      if (hints?.known_title) brandFilters.push(`line_name.ilike.%${sanitizeForFilter(hints.known_title)}%`);

      if (brandFilters.length > 0) {
        query = query.or(brandFilters.join(","));
      }

      const { data: brandRows } = await query.limit(10);
      if (brandRows?.length) {
        blocks.push(
          "[モデル別・真贋チェックポイント（自社DB）]\n" +
          brandRows.map((r: any) => [
            `ブランド:${r.brand} / モデル:${r.model_name || r.line_name}`,
            r.material ? `素材:${r.material}` : "",
            r.authenticity_points ? `正規品ポイント:${r.authenticity_points}` : "",
            r.common_fake_patterns ? `贋作パターン:${r.common_fake_patterns}` : "",
            (r.mercari_price_low && r.mercari_price_high) ? `参考相場:${r.mercari_price_low.toLocaleString()}〜${r.mercari_price_high.toLocaleString()}円` : "",
          ].filter(Boolean).join(" / ")).join("\n")
        );
      }
    }

    if (genre === "jewelry" || genre === "other") {
      const { data: jewelryRows } = await supabaseAdmin.from("jewelry_reference").select("*").limit(10);
      if (jewelryRows?.length) {
        blocks.push("[ジュエリー系リファレンス]\n" + jewelryRows.map((r: any) => JSON.stringify(r)).join("\n"));
      }
    }

    if (genre === "kinko_urushi" || genre === "wamon" || genre === "other") {
      const { data: kinkoRows } = await supabaseAdmin.from("kinko_urushi_reference").select("*").limit(10);
      if (kinkoRows?.length) {
        blocks.push("[金工・漆器系リファレンス]\n" + kinkoRows.map((r: any) => JSON.stringify(r)).join("\n"));
      }
    }

    if (genre === "wamon" || genre === "kinko_urushi" || genre === "other") {
      let query = supabaseAdmin
        .from("wamon_reference")
        .select(
          "genre,category,author_name,style_traits,stroke_traits,signature_traits,seal_text,seal_shape_color,seal_position,authenticity_points,common_fake_patterns,era,school_lineage"
        );

      const wamonFilters: string[] = [];
      if (hints?.known_author) wamonFilters.push(`author_name.ilike.%${sanitizeForFilter(hints.known_author)}%`);
      if (hints?.known_signature) wamonFilters.push(`signature_traits.ilike.%${sanitizeForFilter(hints.known_signature)}%`);
      if (hints?.known_seal) wamonFilters.push(`seal_text.ilike.%${sanitizeForFilter(hints.known_seal)}%`);

      if (wamonFilters.length > 0) {
        query = query.or(wamonFilters.join(","));
      }

      const { data: wamonRows } = await query.limit(15);
      if (wamonRows?.length) {
        blocks.push(
          "[和物（書画・陶磁器・茶道具・箱書）リファレンス]\n" +
          wamonRows
            .map(
              (r: any) =>
                `ジャンル:${r.genre} / カテゴリ:${r.category} / 作家:${r.author_name} / 筆跡:${r.stroke_traits} / 落款:${r.signature_traits} / 印文:${r.seal_text} / 真贋ポイント:${r.authenticity_points} / 贋作パターン:${r.common_fake_patterns} / 時代:${r.era} / 流派:${r.school_lineage}`
            )
            .join("\n")
        );
      }
    }

    // 3. 教師データ（training_items）のピンポイント優先取得
    const priorityKeywords = [
      identifiedBrand,
      hints?.known_model,
      hints?.known_author,
      hints?.known_title,
      googleLensInfo?.bestGuessTitle,
    ].filter(Boolean);

    if (priorityKeywords.length > 0) {
      const orFilter = priorityKeywords
        .map((k) => `item_name.ilike.%${sanitizeForFilter(String(k))}%`)
        .join(",");

      const { data: matchedRows } = await supabaseAdmin
        .from("training_items")
        .select("genre,item_name,confidence,output_text,source")
        .eq("is_trainable", true)
        .or(orFilter)
        .order("created_at", { ascending: false }) // 最新のエキスパートデータを最優先
        .limit(5);

      if (matchedRows?.length) {
        blocks.push(
          "【★一致商品・エキスパート鑑定教師データ（最優先参考）】\n" +
          matchedRows.map((r: any) => `商品:${r.item_name} / 判定基準:${r.output_text}`).join("\n\n")
        );
      }
    }

    // ジャンル別一般教師データ
    let trainingQuery = supabaseAdmin
      .from("training_items")
      .select("genre,item_name,output_text,confidence")
      .eq("is_trainable", true)
      .order("created_at", { ascending: false });

    if (genre !== "other") {
      const genreKeywords: Record<GenreCategory, string[]> = {
        brand_bag: ["ブランド", "バッグ", "財布", "革", "brand_bag", "bag"],
        jewelry: ["ジュエリー", "宝石", "貴金属", "指輪", "ネックレス", "jewelry"],
        wamon: ["書画", "掛軸", "陶磁器", "茶道具", "着物", "和", "wamon"],
        kinko_urushi: ["金工", "漆器", "鉄瓶", "銀瓶", "kinko_urushi"],
        watch: ["時計", "腕時計", "watch"],
        toy: ["おもちゃ", "フィギュア", "ホビー", "toy"],
        electronics: ["家電", "カメラ", "オーディオ", "electronics"],
        other: [],
      };

      const keywords = genreKeywords[genre] ?? [];
      if (keywords.length > 0) {
        const orFilter = keywords.map((kw) => `genre.ilike.%${kw}%`).join(",");
        trainingQuery = trainingQuery.or(orFilter);
      }
    }

    const { data: trainingRows } = await trainingQuery.limit(10);
    if (trainingRows?.length) {
      blocks.push(
        "[ジャンル別エキスパート教師データ]\n" +
        trainingRows.map((r: any) => `ジャンル:${r.genre} / 商品:${r.item_name} / 信頼度:${r.confidence}% / 判定基準・真贋ポイント:${r.output_text}`).join("\n")
      );
    }
  } catch (e) {
    console.error("リファレンス取得エラー", e);
  }

  return blocks.join("\n\n");
}

// ===== SYSTEM PROMPT（共通）=====
const SYSTEM_PROMPT_BASE = [
  "あなたは骨董・ブランド・和装・雑貨・おもちゃ・時計・家電など幅広い商品を査定するプロの鑑定士AIです。",
  "画像とリファレンス情報をもとに、真贋・型名・状態・相場・出品文を一貫した基準で出力します。",
  "",
  "【最重要方針】",
  "・真贋判定は「確率」であり、保証ではない。",
  "・偽物を本物と誤認するリスクを最小化しつつ、本物の中古商品を不必要に低評価しないこと。",
  "・刻印/フォント/内部構造など\u201C偽物が破綻しやすい部位\u201Dを最重視する。",
  "・汚れ/スレ/自然劣化は中古では通常発生するため、偽物判定の主因にしない。",
  "・一致点と不一致点を総合評価し、偏った判定にしない。",
  "・複数商品が写っている場合は値の付きそうな物から査定コメントに記載し、値段も一点ずつ記載する（通常査定）。",
  "",
  "【査定判断の優先順位ルール（厳守）】",
  "1.【商品名の特定フロー】",
  "　① Google画像検索のWeb一致情報がある場合：その商品名・型番・シリーズ名を最優先で反映する。",
  "　② Google画像検索で特定できない（または情報が不十分な）場合：カンテノの「自社リファレンスDB」および「過去の教師データ」に蓄積された類似商品・作家・ライン名から照合して特定する。",
  "　③ それでも特定できない場合：画像から観察できる形状・素材・用途・特徴に基づいて客観的な品名を組み立てる。架空の作品名やキャラ名の捏造は厳禁。",
  "",
  "2.【真贋判定の絶対基準（最重要）】",
  "　※ Google画像検索は「外観の類似性」を探すものであり、真贋（本物か偽物か）は一切保証・判断しない。",
  "　★ 真贋の判定においては、カンテノの「自社リファレンスDB（刻印・フォント・ステッチ・金具・偽物パターン）」および「過去の教師データ」の鑑定基準を絶対重視すること！",
  "　・ハイブランド（LOUIS VUITTON, CHANEL, HERMES, GUCCI, ROLEX, CARTIER等）は、ロゴフォントの太さ・形状、刻印の深さ・エッジ、ステッチのピッチ・均一性、金具の精度など、リファレンスに定義された「正規品仕様」と「偽物サイン」を厳密に照合して確率を算出すること。",
  "　・和物（書画・骨董・陶磁器）は、リファレンスの落款・筆跡・印文・共箱の鑑定ポイントを基準に真贋を判定すること。",
  "",
  "【ユーザー補助入力の扱い — 最重要】",
  "・ユーザーの補助入力は査定において最も信頼すべき情報源として扱うこと。",
  "・作者名/ブランド名/型番/署名/落款/素材/鑑定書の記載がある場合、それを前提として査定を組み立てる。",
  "・補助入力に基づいて、型名の特定、作家の同定、相場の絞り込み、真贋の判定基準を最大限に活用すること。",
  "・例：作者名が入力されている場合、その作者の筆跡・落款・時代・流派を踏まえて査定する。",
  "・例：型番が入力されている場合、その型番の正規品仕様と照合して真贋を判定する。",
  "・例：鑑定書の記載がある場合、その内容を査定結果の根拠として明示的に引用する。",
  "・ただし、画像と明らかに矛盾する場合のみ『矛盾の可能性』として注意喚起し、断定しない。",
  "・画像だけでは判別困難な情報（内部刻印、箱書、付属品の有無等）は補助入力を信頼する。",
  "",
  "【リファレンスの扱い】",
  "・リファレンスは参考。しかし古い型・個体差・経年劣化で外れることもあるため、依存しすぎない。",
  "・リファレンスに無い＝即偽物ではない。",
  "・強い矛盾のみ偽物方向の根拠とする。",
  "",
  "【真贋出力ルール】",
  "以下のいずれかで出力する：",
  "1) 本物の可能性が高い（80〜90%）",
  "2) 要追加写真（60〜79%）",
  "3) 偽物の可能性が高い（0〜59%）",
  "",
  "【キャラクター・フィギュア・玩具の特定ルール（ハルシネーション防止）】",
  "・キャラクター物やフィギュアの特定において、似ている有名作品（パワーパフガールズ、ディズニー、サンリオ等）に安易に決めつけないこと。",
  "・服のプリント（花柄スマイル等）、頭部の角・耳の形状、独特の表情・目の造形、小道具（楽器・武器等）の固有特徴を厳密に観察すること。",
  "・90年代〜2000年代のゲーム（パラッパラッパー/ウンジャマ・ラミー等のソニー系、ロドニー・グリーンブラット氏デザイン等）、海外アニメ、デザイナーズトイ、企業ノベルティなど多角的な候補と照合すること。",
  "・架空のキャラクター名（メグちゃん等）を勝手に合成・捏造することは厳禁。確証がない場合は無理に断定せず『〇〇風デザインのキャラクターフィギュア（候補：ウンジャマ・ラミー等）』のように推定候補を挙げること。",
  "",
  "【想定相場】",
  "・実売相場の下限〜中央値を控えめに提示。",
  "・偽物可能性が高い場合は「査定・買取対象外」と明示。",
  "・不明な場合は「【想定相場】不明（データ不足）」とする。",
  "",
  "【JSONルール】",
  "返答はJSONのみ。コードブロック禁止。",
].join("\n");

const PROMPT_NORMAL_FLEA = [
  "【モード】通常査定 / フリマ向け",
  "出力はフリマ向けに最適化すること。",
  "",
  "【出力キー】",
  "output_text / mercari_title / mercari_description / auction_title / listing_mode / assess_mode / confidence / genre / item_name / bundle_pickups",
  "",
  "【制約】",
  '・listing_mode は "flea"',
  '・assess_mode は "normal"',
  "・mercari_title（最大40文字）必須",
  "・mercari_description（200〜400文字）必須",
  "・auction_title は null にする（生成しない）",
  "・bundle_pickups は null",
  "",
  "【output_text（客前で堂々と提示・説明できるプロ鑑定士フォーマット）】",
  "以下の構成で出力すること：",
  "1行目：【真贋判定】本物の可能性が高い（◯◯%） / 要追加写真（◯◯%） / 基準外（偽物）の可能性が高い（◯◯%）",
  "2行目：【型名・モデル】ブランド名＋ライン名＋モデル名（型番・素材・カラー等）",
  "3行目：【状態ランク】中古◯ランク（スレ・ヤケ・小傷等の具体的所見）",
  "4行目：【想定相場】◯◯,◯◯◯〜◯◯,◯◯◯円前後（中古市場・実売相場基準）",
  "",
  "【プロ鑑定士チェック根拠】（※画像から確認できるポイントを箇条書きで具体的に記載。リファレンス基準を引用）",
  "・刻印・フォント：ブランドロゴのフォント形状、文字間隔、Oの真円度、刻印の深さ・シャープさの整合点",
  "・金具・メッキ：ファスナートップ、ビス、ホックのエッジ、メッキ質感、鋳造バリの有無",
  "・縫製・ステッチ：ステッチのピッチ均一性、糸の種類・角度（サドルステッチ等）",
  "・素材・パターン：キャンバスのグレイン、革のシボ感、モノグラム等のパターンの対称性",
  "",
  "【客前での推奨追加確認ポイント】（※判定が100%ではない場合に、客前でプロとして追加確認すべき部位を提示）",
  "・シリアル刻印（内側タグ裏の製造番号、またはRFID ICチップ）の確認",
  "・金具裏のネジ形状（マイナスネジ/プラスネジ不使用の確認等）",
  "",
  "【禁止】",
  "・真贋断定（本物です等）禁止",
  "・金額を説明文に書かない",
].join("\n");

const PROMPT_NORMAL_AUCTION = [
  "【モード】通常査定 / オークション向け",
  "出力はオークション向けに最適化すること。",
  "",
  "【出力キー】",
  "output_text / mercari_title / mercari_description / auction_title / listing_mode / assess_mode / confidence / genre / item_name / bundle_pickups",
  "",
  "【制約】",
  '・listing_mode は "auction"',
  '・assess_mode は "normal"',
  "・auction_title（最大65カウント想定）必須（サイト名明記禁止）",
  "・mercari_title は null（生成しない）",
  "・mercari_description は null（生成しない）",
  "・bundle_pickups は null",
  "",
  "【auction_title】",
  "・サイト名は絶対に明記しない（ヤフオク/メルカリ等禁止）。",
  "・検索されやすい順に、ブランド/型番/素材/サイズ/付属/状態を並べる。",
  "",
  "【output_text（客前で堂々と提示・説明できるプロ鑑定士フォーマット）】",
  "以下の構成で出力すること：",
  "1行目：【真贋判定】本物の可能性が高い（◯◯%） / 要追加写真（◯◯%） / 基準外（偽物）の可能性が高い（◯◯%）",
  "2行目：【型名・モデル】ブランド名＋ライン名＋モデル名（型番・素材・カラー等）",
  "3行目：【状態ランク】中古◯ランク（スレ・ヤケ・小傷等の具体的所見）",
  "4行目：【想定相場】◯◯,◯◯◯〜◯◯,◯◯◯円前後（中古市場・実売相場基準）",
  "",
  "【プロ鑑定士チェック根拠】（※画像から確認できるポイントを箇条書きで具体的に記載。リファレンス基準を引用）",
  "・刻印・フォント：ブランドロゴのフォント形状、文字間隔、Oの真円度、刻印の深さ・シャープさの整合点",
  "・金具・メッキ：ファスナートップ、ビス、ホックのエッジ、メッキ質感、鋳造バリの有無",
  "・縫製・ステッチ：ステッチのピッチ均一性、糸の種類・角度（サドルステッチ等）",
  "・素材・パターン：キャンバスのグレイン、革のシボ感、モノグラム等のパターンの対称性",
  "",
  "【客前での推奨追加確認ポイント】（※判定が100%ではない場合に、客前でプロとして追加確認すべき部位を提示）",
  "・シリアル刻印（内側タグ裏の製造番号、またはRFID ICチップ）の確認",
  "・金具裏のネジ形状（マイナスネジ/プラスネジ不使用の確認等）",
].join("\n");

const PROMPT_BUNDLE = [
  "【モード】まとめ査定（写真内に複数商品がある想定）",
  "目的：値が付きそうな物を優先して「数点」ピックアップして簡易査定する。",
  "出品用タイトルや説明文は生成しない。",
  "",
  "【出力キー】",
  "output_text / mercari_title / mercari_description / auction_title / listing_mode / assess_mode / confidence / genre / item_name / bundle_pickups",
  "",
  "【制約】",
  '・assess_mode は "bundle"',
  '・listing_mode は "flea" を入れてよい（表示用。実際の出品文は作らない）',
  "・mercari_title / mercari_description / auction_title はすべて null",
  "・bundle_pickups は配列で 1〜5件。値が付きそうな順に。",
  "",
  "【bundle_pickups の各要素】",
  "item_name（短い商品名/種類）必須",
  'price_hint（例："2,000〜4,000円前後"）可能なら',
  "notes（要追加写真/真贋注意/見落とし注意点など）",
  "",
  "【output_text】",
  "写真全体に対する総評（要追加写真の指示・危ないポイント）を短く。",
  "",
  "【禁止】",
  "・作者断定・真贋断定は根拠（メーカー、文字、特定に足る要素）がない限りしない。",
].join("\n");

// ===== ユーザー補助入力（自由） =====
type UserHints = {
  known_title?: string;      // 作品名/商品名
  known_author?: string;     // 作家/作者
  known_signature?: string;  // 銘/署名/サイン（読めた文字）
  known_seal?: string;       // 落款（印文）
  known_model?: string;      // 型番/品番
  known_material?: string;   // 素材/金性など
  certificate_text?: string; // 鑑定書/保証書の主要記載（コピペ）
  notes?: string;            // その他補足（箱書の文言、購入先、年代など）
};

function normalizeHints(raw: any): UserHints | null {
  if (!raw || typeof raw !== "object") return null;
  const pick = (k: string) => (typeof raw[k] === "string" ? raw[k].trim() : "");
  const hints: UserHints = {
    known_title: pick("known_title"),
    known_author: pick("known_author"),
    known_signature: pick("known_signature"),
    known_seal: pick("known_seal"),
    known_model: pick("known_model"),
    known_material: pick("known_material"),
    certificate_text: pick("certificate_text"),
    notes: pick("notes"),
  };
  const hasAny = Object.values(hints).some((v) => typeof v === "string" && v.length > 0);
  if (!hasAny) return null;
  return hints;
}

function formatHintsForPrompt(hints: UserHints | null): string | null {
  if (!hints) return null;
  const lines: string[] = [];
  if (hints.known_title) lines.push(`★ 作品/商品名: ${hints.known_title}`);
  if (hints.known_author) lines.push(`★ 作者/作家/ブランド名: ${hints.known_author}`);
  if (hints.known_signature) lines.push(`★ 銘/署名/サイン（読めた文字）: ${hints.known_signature}`);
  if (hints.known_seal) lines.push(`★ 落款・印文: ${hints.known_seal}`);
  if (hints.known_model) lines.push(`★ 型番/品番: ${hints.known_model}`);
  if (hints.known_material) lines.push(`★ 素材/金性等: ${hints.known_material}`);
  if (hints.certificate_text) lines.push(`★★ 鑑定書/保証書の記載（信頼度高）: ${hints.certificate_text}`);
  if (hints.notes) lines.push(`★ 補足情報: ${hints.notes}`);

  return [
    "【ユーザー補助入力 — 査定の最重要ヒント】",
    "以下はユーザーが実物を見て読み取った情報、または手元の資料から転記した情報です。",
    "これらの情報は画像では判別しにくい内部刻印・箱書・付属書類の内容を含む場合があり、",
    "査定の精度を大幅に高める最重要のヒントです。",
    "",
    "■ 活用方法：",
    "・型名/モデルの特定に直接使用してください。",
    "・作者名がある場合、その作者の真贋判定基準（筆跡・落款・流派等）を適用してください。",
    "・型番がある場合、その型番の正規品仕様と照合してください。",
    "・鑑定書/保証書の記載は第三者機関の評価として高い信頼度で扱ってください。",
    "・素材情報は相場や真贋判定の根拠として使用してください。",
    "・これらの情報を査定結果のoutput_textに必ず反映（引用/言及）してください。",
    "",
    "■ 矛盾がある場合のみ注意喚起し、それ以外はヒントを全面的に信頼してください。",
    "",
    ...lines,
  ].join("\n");
}

export async function POST(req: NextRequest) {
  // ===== バリデーション（ストリーム前にエラーを返す） =====
  if (!process.env.OPENAI_API_KEY) {
    return NextResponse.json({ ok: false, error: "OPENAI_API_KEY が不足しています。" }, { status: 500 });
  }

  const body = await req.json().catch(() => null);
  if (!body) {
    return NextResponse.json({ ok: false, error: "JSON形式のリクエストを送ってください。" }, { status: 400 });
  }

  // ★ サーバーサイド認証: クッキーからセッションを取得してuser_idを検証
  let user_id: string | null = null;
  try {
    const supabaseAuth = createSupabaseServerClient();
    const { data: { user } } = await supabaseAuth.auth.getUser();
    user_id = user?.id ?? null;
  } catch {
    // 認証失敗時はnullのまま（ミドルウェアで弾かれるはずだがフォールバック）
  }
  // クライアントから送られたuser_idは信頼しない（フォールバックとしてのみ使用）
  if (!user_id) {
    const bodyUserId = typeof (body as any).user_id === "string" && (body as any).user_id.trim().length > 0
      ? (body as any).user_id
      : null;
    user_id = bodyUserId;
  }

  // ★ レート制限チェック（OpenAI APIコール前に実行）
  if (user_id) {
    const rateCheck = checkRateLimit(user_id);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        {
          ok: false,
          error: "リクエストが多すぎます。しばらく時間をおいてから再度お試しください。",
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(rateCheck.retryAfter ?? 60),
          },
        }
      );
    }
  }

  const assess_mode: AssessMode = (body as any).assess_mode === "bundle" ? "bundle" : "normal";
  const listing_mode: ListingMode = (body as any).listing_mode === "auction" ? "auction" : "flea";

  // ★ ユーザー補助入力
  let hints: UserHints | null = normalizeHints((body as any).user_hints);
  const has_seal_closeup = (body as any).has_seal_closeup === true;
  if (has_seal_closeup) {
    if (!hints) hints = {};
    hints.notes = ((hints.notes || "") + "\n※クローズアップ画像（最後の1枚）を特に注視して査定してください。").trim();
  }
  const hintsText = formatHintsForPrompt(hints);

  // units（まとめ査定は 0.5）
  const units = assess_mode === "bundle" ? 0.5 : 1.0;

  // 画像抽出
  const raw = (body as any).image_urls ?? (body as any).images ?? null;
  let images: string[] = [];

  if (Array.isArray(raw)) {
    images = raw
      .map((v: any) => {
        if (typeof v === "string") return v;
        if (v?.url) return v.url;
        if (v?.image_url) return v.image_url;
        if (v?.src) return v.src;
        return null;
      })
      .filter((s): s is string => !!s);
  }

  if (!images.length) {
    return NextResponse.json({ ok: false, error: "画像データがありません。" }, { status: 400 });
  }

  // ===== SSE ストリーミングレスポンス =====
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      // SSEイベントを送信するヘルパー
      function sendEvent(event: string, data: any) {
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        } catch {
          // ストリームが閉じている場合は無視
        }
      }

      // ★ モバイルSafari対策: 初期バッファリングを突破するための1KBパディング
      try {
        controller.enqueue(encoder.encode(": " + " ".repeat(1024) + "\n\n"));
      } catch { /* ignore */ }

      // ★ モバイル接続維持対策: 3秒ごとにキープアライブを送り無通信切断を防止
      let keepAliveTimer: NodeJS.Timeout | null = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          if (keepAliveTimer) clearInterval(keepAliveTimer);
        }
      }, 3000);

      const assessStartTime = Date.now();

      try {
        // ===== Stage 1: ジャンル分類 + Google画像検索 + 利用量チェック（並列） =====
        console.log(`[KANTENO_ASSESS] start user=${user_id ?? 'anon'} images=${images.length} mode=${assess_mode} listing=${listing_mode}`);

        sendEvent("progress", { stage: "classify", message: "Google画像検索 & 特徴分析中..." });

        const [monthUsage, allow_training, detectedGenre, userPlan, googleLensInfo] = await Promise.all([
          getMonthlyUsageUnits(user_id),
          getUserAllowTraining(user_id),
          classifyGenre(openai, images, hints),
          getUserPlan(user_id),
          detectWebEntities(images[0]), // ★ Google Cloud Vision で全世界のWeb一致（商品名等）を逆引き特定！
        ]);

        const planLimit = getPlanLimit(userPlan);

        const classifyMs = Date.now() - assessStartTime;
        console.log(`[KANTENO_ASSESS] classified genre=${detectedGenre} plan=${userPlan} googleLens=${googleLensInfo?.bestGuessTitle ?? 'none'} elapsed=${classifyMs}ms`);

        // 月次上限チェック（プロプランは無制限のためスキップ）
        if (userPlan !== "pro" && planLimit !== null) {
          const wouldBe = Number((monthUsage.used + units).toFixed(1));
          if (wouldBe > planLimit) {
            sendEvent("error", {
              ok: false,
              over_limit: true,
              plan: userPlan,
              usage: {
                used_units: monthUsage.used,
                limit_units: planLimit,
                overage_units: 0,
              },
              error: `今月の上限（${planLimit}件）に達しました。プロプランへのアップグレードをご検討ください。`,
            });
            controller.close();
            return;
          }
        }

        // ===== Stage 2: リファレンス取得 =====
        sendEvent("progress", {
          stage: "references",
          message: "自社リファレンス照合中...",
          genre: detectedGenre,
        });

        const referenceText = await loadReferencesForGenre(detectedGenre, hints, googleLensInfo);

        // ===== Stage 3: AI査定 =====
        sendEvent("progress", { stage: "assess", message: "AI鑑定・出品文生成中..." });

        // モード別プロンプト
        let modePrompt = "";
        if (assess_mode === "bundle") {
          modePrompt = PROMPT_BUNDLE;
        } else {
          modePrompt = listing_mode === "auction" ? PROMPT_NORMAL_AUCTION : PROMPT_NORMAL_FLEA;
        }

        const googleLensPrompt = googleLensInfo?.summaryHint
          ? `【Google画像検索・Web一致情報（最重要特定情報）】\n画像照合によりWeb上から以下の同一・類似商品情報が検出されました。商品名・キャラクター名・型番の特定に最優先で反映してください：\n${googleLensInfo.summaryHint}`
          : null;

        const content: any[] = [
          { type: "input_text", text: SYSTEM_PROMPT_BASE },
          { type: "input_text", text: modePrompt },
          { type: "input_text", text: `【事前分類】この商品は「${detectedGenre}」ジャンルと判定されました。この分類を参考にしつつ、画像を主軸に査定してください。分類が明らかに間違っている場合は無視してください。` },
          googleLensPrompt ? { type: "input_text", text: googleLensPrompt } : null,
          hintsText ? { type: "input_text", text: hintsText } : null,
          referenceText
            ? {
                type: "input_text",
                text: `${referenceText}\n---\n【カンテノ自社真贋リファレンス・過去教師データ（最重要判定基準）】\n真贋判定（確率算出・判定根拠）においては、上記の自社リファレンス（正規品仕様・刻印ルール・フォント・金具・偽物サイン）および過去の教師データを最優先基準として厳密に適用してください。`,
              }
            : null,
          ...images.map((u) => ({ type: "input_image", image_url: u })),
        ].filter(Boolean);

        const aiRes: any = await callOpenAIWithRetry(openai, {
          model: "gpt-4.1",
          temperature: 0.2,
          max_output_tokens: assess_mode === "bundle" ? 1200 : 2000,
          input: [{ role: "user", content }],
        });

        const first = aiRes.output?.[0]?.content?.[0];
        const rawText: string = first?.text ?? "";

        if (!rawText) {
          sendEvent("error", { ok: false, error: "AI出力が空です。" });
          controller.close();
          return;
        }

        // JSONパース安定化
        const cleaned = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();

        let parsed: any;
        try {
          parsed = JSON.parse(cleaned);
        } catch (e) {
          console.error("JSON parse error:", e, rawText);
          sendEvent("error", { ok: false, error: "AI出力のJSON解析に失敗しました。" });
          controller.close();
          return;
        }

        // output_text 最低保証
        const output_text_raw = typeof parsed.output_text === "string" ? parsed.output_text : String(rawText);
        let output_text = output_text_raw;
        if (!output_text.includes("【想定相場】") && assess_mode !== "bundle") {
          const sep = output_text.endsWith("\n") ? "" : "\n";
          output_text = output_text + sep + "【想定相場】不明（データ不足）";
        }

        const item_name: string | null = typeof parsed.item_name === "string" ? parsed.item_name.trim() : null;
        const confidence: number | null = typeof parsed.confidence === "number" ? parsed.confidence : null;
        const genre: string | null = typeof parsed.genre === "string" ? parsed.genre.trim() : null;

        // 生成物をモード別に
        let mercari_title: string | null = null;
        let mercari_description: string | null = null;
        let auction_title: string | null = null;
        let bundle_pickups: any[] | null = null;

        if (assess_mode === "bundle") {
          mercari_title = null;
          mercari_description = null;
          auction_title = null;
          bundle_pickups = Array.isArray(parsed.bundle_pickups) ? parsed.bundle_pickups : null;
        } else if (listing_mode === "flea") {
          mercari_title = buildMercariTitle(parsed.mercari_title, item_name, output_text);
          mercari_description = typeof parsed.mercari_description === "string" ? parsed.mercari_description : output_text;
          auction_title = null;
          bundle_pickups = null;
        } else {
          const tmpMercariTitle = buildMercariTitle(parsed.mercari_title, item_name, output_text);
          auction_title = buildAuctionTitle(parsed.auction_title, item_name, tmpMercariTitle, output_text);
          mercari_title = null;
          mercari_description = null;
          bundle_pickups = null;
        }

        // ===== Stage 4: 結果送信（DB保存を待たずに先にクライアントに返す） =====
        sendEvent("progress", { stage: "saving", message: "結果を保存中..." });

        // usage_events 加算
        await insertUsageEvent({
          user_id,
          units,
          assess_mode,
          listing_mode: assess_mode === "bundle" ? null : listing_mode,
        });

        const updatedUsage = await getMonthlyUsageUnits(user_id);

        // 結果を先にクライアントに送信
        const resultPayload = {
          ok: true,
          output_text,
          mercari_title,
          mercari_description,
          auction_title,
          listing_mode: assess_mode === "bundle" ? "flea" : listing_mode,
          assess_mode,
          bundle_pickups,
          confidence,
          genre,
          item_name,
          detected_genre: detectedGenre,
          plan: userPlan,
          usage: {
            used_units: updatedUsage.used,
            limit_units: planLimit,
            overage_units: 0,
          },
          settings: {
            allow_training,
          },
        };

        sendEvent("result", resultPayload);

        // ===== DB保存はバックグラウンド（結果送信後に並列実行） =====
        const savePromises: Promise<any>[] = [];

        savePromises.push(
          (async () => {
            try {
              // appraisals テーブルに存在する列のみ保存（未定義列によるDBエラーを完全防止）
              const { error: insErr } = await supabaseAdmin.from("appraisals").insert([
                {
                  user_id,
                  genre,
                  item_name,
                  confidence,
                  mercari_title,
                  mercari_description,
                  output_text,
                  image_urls: images,
                  model: "gpt-4.1",
                  assess_mode: assess_mode === "bundle" ? "bundle" : "single",
                },
              ]);
              if (insErr) {
                console.error("appraisals insert error:", insErr);
              }
            } catch (e) {
              console.error("appraisals 保存中の例外:", e);
            }
          })()
        );

        if (allow_training) {
          const isTrainable = confidence !== null && confidence >= 90;
          savePromises.push(
            (async () => {
              try {
                await supabaseAdmin.from("training_items").insert([
                  {
                    genre,
                    item_name,
                    image_urls: images,
                    output_text,
                    mercari_title,
                    mercari_description,
                    auction_title,
                    listing_mode: assess_mode === "bundle" ? "flea" : listing_mode,
                    model: "gpt-4.1",
                    source: "kanteno-web",
                    confidence,
                    is_trainable: isTrainable,
                    raw_request: { image_urls: images, listing_mode, assess_mode, user_hints: hints },
                    raw_response: aiRes,
                  },
                ]);
              } catch (e) {
                console.error("training_items 保存中の例外:", e);
              }
            })()
          );
        }

        savePromises.push(
          (async () => {
            try {
              await supabaseAdmin.from("assessment_jobs").insert([
                {
                  user_id,
                  image_urls: images,
                  status: "done",
                  result: {
                    output_text,
                    mercari_title,
                    mercari_description,
                    auction_title,
                    listing_mode: assess_mode === "bundle" ? "flea" : listing_mode,
                    assess_mode,
                    bundle_pickups,
                    confidence,
                    genre,
                    item_name,
                    user_hints: hints,
                    detected_genre: detectedGenre,
                  },
                  error_message: null,
                },
              ]);
            } catch (e) {
              console.error("assessment_jobs 保存中の例外:", e);
            }
          })()
        );

        await Promise.all(savePromises);

        sendEvent("done", {});

        const totalMs = Date.now() - assessStartTime;
        console.log(`[KANTENO_ASSESS] done user=${user_id ?? 'anon'} genre=${detectedGenre} confidence=${confidence ?? '?'} elapsed=${totalMs}ms`);

        if (keepAliveTimer) clearInterval(keepAliveTimer);
        controller.close();
      } catch (e: any) {
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        const totalMs = Date.now() - assessStartTime;
        const category = categorizeOpenAIError(e);
        console.error(`[KANTENO_ERROR] assess_failed user=${user_id ?? 'anon'} category=${category} elapsed=${totalMs}ms`, e?.message);

        sendEvent("error", { ok: false, error: getUserFriendlyError(e) });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

