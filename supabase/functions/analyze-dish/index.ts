// Supabase Edge Function: Analyze dish photos with OpenAI Vision
// Deploy: supabase functions deploy analyze-dish
// Required secret: OPENAI_API_KEY

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

async function requireAuth(req: Request): Promise<Response | null> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return new Response(
      JSON.stringify({ error: 'Unauthorized', dishes: [] }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }
  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { Authorization: authHeader, apikey: supabaseAnonKey },
  });
  if (!res.ok) {
    return new Response(
      JSON.stringify({ error: 'Unauthorized', dishes: [] }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }
  return null;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const authErr = await requireAuth(req);
  if (authErr) return authErr;

  try {
    const { image, known } = await req.json();
    // Dishes already saved (or on the saved menu) at this restaurant. Receipts
    // abbreviate ("CHK TKA MSL"), so the model is the one that can tell a line
    // is a dish the person already has — and give its full name.
    const knownNames: string[] = Array.isArray(known)
      ? known.filter((n): n is string => typeof n === 'string' && n.length < 120).slice(0, 400)
      : [];
    // Reject oversized payloads: 10 MB of base64 ≈ 7.5 MB raw — far larger than any reasonable photo.
    if (!image || typeof image !== 'string' || image.length > 10_000_000) {
      return new Response(
        JSON.stringify({ error: 'Invalid or oversized image payload', dishes: [] }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    const apiKey = Deno.env.get('OPENAI_API_KEY');
    if (!apiKey) throw new Error('OPENAI_API_KEY not configured');

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        // gpt-4o-mini read receipts fine but skipped matches to saved dishes
        // now and then ("GRLC NAAN" left unmatched one run in two).
        model: 'gpt-4o',
        messages: [
          {
            role: 'system',
            content: `You are a food identification expert. Identify ONLY actual food items, dishes, and beverages — nothing else. Ignore utensils, plates, napkins, furniture, people, decor, prices, taxes, service charges, and any non-food objects.

For each food/drink item, provide:
1. "name": the item name (as shown on any menu/receipt, or a clear description)
2. "dish_type": one of appetizer, salad, soup, side, entree, drink, dessert
3. "choice": the protein or main option chosen for it, or null
4. "modifiers": any other options or requests for it, or null

Receipts and order screens list the options picked for an item on the smaller (often grey or indented) lines directly under it, e.g.
  Pad See Ew
  Crispy Tofu
  Coconut Soup (TomKha)
  Soft Tofu • No Spicy
Those lines belong to the item above them — never list them as items of their own. Put the protein / main choice (Chicken, Beef, Shrimp, Crispy Tofu, Soft Tofu, Veggie, Lamb, Paneer…) in "choice" and everything else (spice level, "No Spicy", "Extra sauce", "No onions", size) in "modifiers", joined with ", ". Read these lines carefully; they matter.

If the image shows a menu or receipt, extract every food line item. If it shows actual food/dishes, describe what you see.

Respond ONLY in this exact JSON format with no other text:
{"dishes": [{"name": "Pad See Ew", "dish_type": "entree", "choice": "Crispy Tofu", "modifiers": null}, {"name": "Coconut Soup (TomKha)", "dish_type": "soup", "choice": "Soft Tofu", "modifiers": "No Spicy"}]}

If no food items are visible, respond: {"dishes": []}${knownNames.length ? `

KNOWN DISHES at this restaurant (already saved, or on its menu):
${knownNames.map((n) => `- ${n}`).join('\n')}

Receipts abbreviate and truncate names ("CHK TKA MSL", "PNR MAKHANI"). EVERY item must include a "matches" field: the exact text of the KNOWN DISHES entry it is the same dish as, copied character for character (keep its spelling and capitals even if they differ from yours), or null if none is. When there is a match, also use that same text as "name". Example: {"name": "PANEER MAKKHANI", "dish_type": "entree", "matches": "PANEER MAKKHANI"}. Only match when it is clearly the same dish — "Samosa" is not "Samosa Chaat", and "Lamb Curry" is not "Chicken Curry". The choice counts: "Red Curry" with Soft Tofu is not a known "Red Curry (Chicken)", but it does match a plain known "Red Curry" or "Red Curry (Soft Tofu)".` : ''}`,
          },
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: {
                  url: `data:image/jpeg;base64,${image}`,
                  // Option lines on an order are small; low detail loses them.
                  detail: 'high',
                },
              },
              {
                type: 'text',
                text: 'List all food items and dishes. JSON only.',
              },
            ],
          },
        ],
        max_tokens: 3000,
        temperature: 0.1,
        response_format: { type: 'json_object' },
      }),
    });

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '{"dishes": []}';

    let parsed;
    try {
      const jsonStr = content.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
      parsed = JSON.parse(jsonStr);
    } catch {
      parsed = { dishes: [] };
    }

    // The protein becomes part of the name — "Pad See Ew (Crispy Tofu)" and
    // "Pad See Ew (Chicken)" are different dishes to rate — and the rest of
    // the options ("No Spicy") go in as notes.
    // A matched line goes back under the known dish's own name ("CHK TKA MSL"
    // → "Chicken Tikka Masala"). The model finds the match reliably but often
    // leaves the receipt's text as the name; a match it invented is dropped.
    type Raw = { name?: unknown; dish_type?: unknown; choice?: unknown; modifiers?: unknown; matches?: unknown };
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const byKey = new Map(knownNames.map((n) => [n.toLowerCase().trim(), n]));
    parsed.dishes = (Array.isArray(parsed.dishes) ? parsed.dishes : [])
      .map((d: Raw) => {
        const base = text(d.name);
        const choice = text(d.choice);
        const modifiers = text(d.modifiers);
        const name = choice && !base.toLowerCase().includes(choice.toLowerCase()) ? `${base} (${choice})` : base;
        const known = text(d.matches) ? byKey.get(text(d.matches).toLowerCase()) : undefined;
        const out: Record<string, string> = { name: known ?? name, dish_type: text(d.dish_type) || 'entree' };
        if (known) out.matches = known;
        // A matched dish keeps its own name, so the choice would be lost
        // unless it is the same as what's saved — say it in the notes.
        const notes = [known && choice && !known.toLowerCase().includes(choice.toLowerCase()) ? choice : '', modifiers]
          .filter(Boolean).join(' · ');
        if (notes) out.notes = notes;
        return out;
      })
      .filter((d: { name: string }) => d.name);

    return new Response(
      JSON.stringify(parsed),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    return new Response(
      JSON.stringify({ error: msg, dishes: [] }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
