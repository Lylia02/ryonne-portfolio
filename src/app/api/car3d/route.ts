/* =========================================================
   /api/car3d — photos become a 3D car with the better, paid AI
   (TRELLIS on fal.ai, about $0.02 per car; 2–4 photos use TRELLIS multi-image).

   Money safety, three locks:
   1. A hard budget: at most CAR3D_MAX cars per "round" (default 80 ≈ 1.6 $ ≈ 1.40 €),
      counted in a small free database (Upstash Redis). When the round is used up,
      the paid AI stops and the page falls back to the free Hugging Face models.
      New round = change CAR3D_ROUND in Vercel (1 → 2) and redeploy: the counter starts at 0.
      No database connected = the paid AI never runs (no counter, no spending).
   2. Optional end date CAR3D_UNTIL (e.g. 2027-01-05): after it, the paid AI is off.
   3. The fal.ai balance itself: prepaid, no auto top-up → it can never spend more than what was put in.
   Plus a per-visitor limit (CAR3D_PER_VISITOR a day, cookie) so one person can't use the whole round.
   The key (FAL_KEY) stays on the server.
   ========================================================= */
import { NextResponse, type NextRequest } from 'next/server';
import { fal } from '@fal-ai/client';
import { Redis } from '@upstash/redis';

export const runtime = 'nodejs';
export const maxDuration = 120;

const PER_DAY = Number(process.env.CAR3D_PER_VISITOR ?? 2);
const MAX = Number(process.env.CAR3D_MAX ?? 80);
const ROUND = process.env.CAR3D_ROUND ?? '1';
const UNTIL = process.env.CAR3D_UNTIL ? Date.parse(process.env.CAR3D_UNTIL) : NaN;
const COOKIE = 'car3d_used';
const COUNTER = `car3d:round:${ROUND}`;

// Upstash Redis: the variables come from Vercel's Upstash integration (either naming)
const redisUrl = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
const redis = redisUrl && redisToken ? new Redis({ url: redisUrl, token: redisToken }) : null;

const on = () => !!process.env.FAL_KEY && !!redis && !(Date.now() > UNTIL);

/* GET: is the paid AI on, and how many cars are left in this round (shown on the page) */
export async function GET() {
  if (!on()) return NextResponse.json({ on: false, left: 0 });
  const used = Number(await redis!.get(COUNTER)) || 0;
  return NextResponse.json({ on: used < MAX, left: Math.max(0, MAX - used) });
}

export async function POST(req: NextRequest) {
  if (!on()) return NextResponse.json({ error: 'off' }, { status: 501 });

  const mine = Number(req.cookies.get(COOKIE)?.value ?? 0) || 0;
  if (mine >= PER_DAY) return NextResponse.json({ error: 'limit' }, { status: 429 });

  // 1 to 4 photos of the same car (front, back, left, right): more sides = a truer car
  const form = await req.formData().catch(() => null);
  const photos = (form?.getAll('photo') ?? []).filter((x): x is File => x instanceof File).slice(0, 4);
  if (!photos.length || photos.some(p => !p.type.startsWith('image/') || p.size > 1_500_000)) {
    return NextResponse.json({ error: 'photo' }, { status: 400 });
  }

  // book one car in the budget BEFORE spending (atomic: two visitors can't take the last one)
  const n = await redis!.incr(COUNTER);
  if (n > MAX) { await redis!.decr(COUNTER); return NextResponse.json({ error: 'budget' }, { status: 402 }); }

  try {
    fal.config({ credentials: process.env.FAL_KEY! });
    const urls = await Promise.all(photos.map(p => fal.storage.upload(p)));
    const result = urls.length > 1
      ? await fal.subscribe('fal-ai/trellis/multi', { input: { image_urls: urls, multiimage_algo: 'stochastic', texture_size: 1024 } })
      : await fal.subscribe('fal-ai/trellis', { input: { image_url: urls[0], texture_size: 1024 } });
    const url = (result.data as { model_mesh?: { url?: string } })?.model_mesh?.url;
    if (!url) throw new Error('no model');
    const res = NextResponse.json({ url, left: Math.max(0, MAX - n) });
    res.cookies.set(COOKIE, String(mine + 1), { maxAge: 60 * 60 * 24, httpOnly: true, sameSite: 'lax', path: '/' });
    return res;
  } catch (e) {
    await redis!.decr(COUNTER); // fal.ai only bills successful results: give the car back to the budget
    const msg = String((e as Error)?.message ?? e);
    console.error('[car3d]', msg);
    const noCredit = /balance|locked|credit|forbidden|403|402/i.test(msg);
    return NextResponse.json({ error: noCredit ? 'credit' : 'failed' }, { status: noCredit ? 402 : 502 });
  }
}
