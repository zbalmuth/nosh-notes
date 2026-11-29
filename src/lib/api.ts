import { supabase } from './supabase';
import type { Restaurant, Dish, RestaurantList, SearchResult, SearchProvider, PlaceDetails, MenuItem, RestaurantMenu } from '../types';

// ─── Auth ───────────────────────────────────────────────────────────────────
export async function signUp(email: string, password: string) {
  return supabase.auth.signUp({ email, password });
}

export async function signIn(email: string, password: string) {
  return supabase.auth.signInWithPassword({ email, password });
}

export async function signOut() {
  return supabase.auth.signOut();
}

export async function getSession() {
  return supabase.auth.getSession();
}

// The signed-in user's id, read from the session the client already holds.
// supabase.auth.getUser() asks the auth server every time — a full round trip
// before every insert, which was most of the wait on "Add Restaurant" and on
// saving scanned dishes. RLS still checks the token server-side.
async function currentUserId(): Promise<string | undefined> {
  const { data: { session } } = await supabase.auth.getSession();
  return session?.user.id;
}

// ─── Lists ──────────────────────────────────────────────────────────────────
export async function getLists(): Promise<RestaurantList[]> {
  const { data, error } = await supabase
    .from('lists')
    .select('*')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function createList(name: string): Promise<RestaurantList> {
  const userId = await currentUserId();
  const { data, error } = await supabase
    .from('lists')
    .insert({ name, user_id: userId })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteList(id: string) {
  const { error } = await supabase.from('lists').delete().eq('id', id);
  if (error) throw error;
}

// ─── Restaurants ────────────────────────────────────────────────────────────
export async function getRestaurants(): Promise<Restaurant[]> {
  const { data, error } = await supabase
    .from('restaurants')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getRestaurant(id: string): Promise<Restaurant> {
  const { data, error } = await supabase
    .from('restaurants')
    .select('*')
    .eq('id', id)
    .single();
  if (error) throw error;
  return data;
}

export async function addRestaurant(restaurant: Partial<Restaurant>): Promise<Restaurant> {
  const userId = await currentUserId();
  const { data, error } = await supabase
    .from('restaurants')
    .insert({ ...restaurant, user_id: userId })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateRestaurant(id: string, updates: Partial<Restaurant>): Promise<Restaurant> {
  const { data, error } = await supabase
    .from('restaurants')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  return data;
}

// Clear the dead menu links written by an earlier version, which built them
// as "<google maps url>/menu" — a URL whose suffix lands inside the query
// string and resolves to nothing. Blanking them makes the app fall back to
// the restaurant's own website. Done in one request rather than per row.
// Reversible: the bad value was derived from google_url.
export async function clearBrokenMenuUrls(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const { data, error } = await supabase
    .from('restaurants')
    .update({ menu_url: '', updated_at: new Date().toISOString() })
    .in('id', ids)
    .select('id');
  if (error) throw error;
  return data?.length ?? 0;
}

export async function deleteRestaurant(id: string) {
  const { error } = await supabase.from('restaurants').delete().eq('id', id);
  if (error) throw error;
}

export async function toggleFavorite(id: string, isFavorite: boolean) {
  return updateRestaurant(id, { is_favorite: isFavorite });
}

// ─── Dishes ─────────────────────────────────────────────────────────────────
export async function getDishes(restaurantId: string): Promise<Dish[]> {
  const { data, error } = await supabase
    .from('dishes')
    .select('*')
    .eq('restaurant_id', restaurantId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function addDish(dish: Partial<Dish>): Promise<Dish> {
  const userId = await currentUserId();
  const { data, error } = await supabase
    .from('dishes')
    .insert({ ...dish, user_id: userId })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// One round trip for a whole import, instead of an auth check and an insert
// per dish.
export async function addDishes(dishes: Partial<Dish>[]): Promise<Dish[]> {
  const userId = await currentUserId();
  const { data, error } = await supabase
    .from('dishes')
    .insert(dishes.map((dish) => ({ ...dish, user_id: userId })))
    .select();
  if (error) throw error;
  return data;
}

export async function updateDish(id: string, updates: Partial<Dish>): Promise<Dish> {
  const { data, error } = await supabase
    .from('dishes')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteDish(id: string) {
  const { error } = await supabase.from('dishes').delete().eq('id', id);
  if (error) throw error;
}

// ─── Dish search (across all user's dishes) ─────────────────────────────────
export async function searchDishes(query: string): Promise<Dish[]> {
  const q = `%${query}%`;
  // Use typed .ilike() instead of raw .or() string interpolation to avoid PostgREST filter injection.
  const [byName, byNotes] = await Promise.all([
    supabase.from('dishes').select('*').ilike('name', q).order('created_at', { ascending: false }).limit(30),
    supabase.from('dishes').select('*').ilike('notes', q).order('created_at', { ascending: false }).limit(30),
  ]);
  if (byName.error) throw byName.error;
  if (byNotes.error) throw byNotes.error;
  const seen = new Set<string>();
  const merged: Dish[] = [];
  for (const dish of [...(byName.data ?? []), ...(byNotes.data ?? [])]) {
    if (!seen.has(dish.id)) {
      seen.add(dish.id);
      merged.push(dish);
    }
  }
  return merged.slice(0, 30);
}

// ─── Search (via Edge Function proxy) ───────────────────────────────────────
// The edge function answers 200 with an empty list and a `warning` when it
// can't search — an unconfigured provider key, a Google error. Dropping that
// string made every such failure look identical to "nothing matched", so it
// is available to callers that want to say why.
export async function searchRestaurantsDetailed(
  query: string,
  provider: SearchProvider,
  location?: string,
  latitude?: number,
  longitude?: number
): Promise<{ results: SearchResult[]; warning?: string }> {
  const { data, error } = await supabase.functions.invoke('search-restaurants', {
    body: { query, provider, location, latitude, longitude },
  });
  if (error) throw new Error(`Search request failed: ${error.message}`);
  return { results: data?.results || [], warning: data?.warning };
}

export async function searchRestaurants(
  query: string,
  provider: SearchProvider,
  location?: string,
  latitude?: number,
  longitude?: number
): Promise<SearchResult[]> {
  const { results } = await searchRestaurantsDetailed(query, provider, location, latitude, longitude);
  return results;
}

// ─── Place details: photos + hours, fetched lazily for one result ───────────
export async function getPlaceDetails(
  id: string,
  provider: SearchProvider
): Promise<PlaceDetails> {
  const { data, error } = await supabase.functions.invoke('place-details', {
    body: { id, provider },
  });
  if (error) throw new Error(`Place details request failed: ${error.message}`);
  return {
    photos: data?.photos || [],
    hours: data?.hours || null,
    menu_url: data?.menu_url || '',
    website: data?.website || '',
    phone: data?.phone || '',
    highlights: data?.highlights || '',
  };
}

// ─── AI Dish Recognition (via Edge Function proxy) ──────────────────────────
// `known`: dish names already saved (or on the saved menu) at this
// restaurant, so a receipt line can come back matched to one of them.
export async function analyzeDishImage(imageBase64: string, known: string[] = []): Promise<{
  dishes: { name: string; dish_type: string; matches?: string; notes?: string }[];
}> {
  const { data, error } = await supabase.functions.invoke('analyze-dish', {
    body: { image: imageBase64, known },
  });
  if (error) throw error;
  return data;
}

// ─── AI Menu URL Analysis (via Edge Function proxy) ─────────────────────────
// A scan of a link takes up to a minute or two. Opening a newly saved
// restaurant starts one in the background, and tapping Import on the same link
// meanwhile used to start a second, paying for and waiting on it from scratch.
// A scan already running for a link is joined instead.
type MenuScan = { dishes: { name: string; dish_type: string }[]; note?: string };
const menuScansInFlight = new Map<string, Promise<MenuScan>>();

export function analyzeMenuUrl(url: string): Promise<MenuScan> {
  const running = menuScansInFlight.get(url);
  if (running) return running;
  const scan = (async () => {
    const { data, error } = await supabase.functions.invoke('analyze-menu-url', {
      body: { url },
    });
    if (error) throw error;
    return data as MenuScan;
  })().finally(() => menuScansInFlight.delete(url));
  menuScansInFlight.set(url, scan);
  return scan;
}

// ─── Cached Restaurant Menus ────────────────────────────────────────────────
// A restaurant's menu is scanned from the web once and stored, so opening it
// again is instant and costs no API call.

export async function getRestaurantMenu(restaurantId: string): Promise<RestaurantMenu | null> {
  const { data, error } = await supabase
    .from('restaurant_menus')
    .select('restaurant_id, source_url, items, note, scanned_at')
    .eq('restaurant_id', restaurantId)
    .maybeSingle();
  // A missing table (feature not migrated yet) must not break the page.
  if (error) return null;
  return data as RestaurantMenu | null;
}

// How long a scan that found nothing is trusted before the automatic
// prefetch will try that restaurant again. An explicit Rescan ignores this.
export const MENU_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

export async function saveRestaurantMenu(
  restaurantId: string,
  sourceUrl: string,
  items: MenuItem[],
  note = '',
): Promise<void> {
  const userId = await currentUserId();
  if (!userId) return;
  await supabase.from('restaurant_menus').upsert({
    restaurant_id: restaurantId,
    user_id: userId,
    source_url: sourceUrl,
    items,
    note,
    scanned_at: new Date().toISOString(),
  });
}

// Scan `url` and cache the result against the restaurant. Returns the items.
export async function scanAndCacheMenu(
  restaurantId: string,
  url: string,
): Promise<{ items: MenuItem[]; note: string }> {
  const result = await analyzeMenuUrl(url);
  const items: MenuItem[] = (result.dishes || []).map((d) => ({
    name: d.name,
    dish_type: d.dish_type,
  }));
  // Record the attempt even when it found nothing, so a page that has no
  // readable menu isn't rescanned — and re-billed — on every single visit.
  // A thrown error is deliberately not recorded, so a network blip still
  // retries, and MENU_RETRY_MS lets a barren result be tried again later.
  await saveRestaurantMenu(restaurantId, url, items, result.note || '');
  return { items, note: result.note || '' };
}

// ─── Photo Upload ───────────────────────────────────────────────────────────
export async function uploadPhoto(file: File, bucket: string, path: string): Promise<string> {
  const { error } = await supabase.storage.from(bucket).upload(path, file);
  if (error) throw error;
  const { data } = supabase.storage.from(bucket).getPublicUrl(path);
  return data.publicUrl;
}

// ─── Cuisine Tags ───────────────────────────────────────────────────────────
export async function getAllCuisineTags(): Promise<string[]> {
  const { data, error } = await supabase
    .from('restaurants')
    .select('cuisine_tags');
  if (error) throw error;
  const tags = new Set<string>();
  data?.forEach((r: { cuisine_tags: string[] }) => {
    r.cuisine_tags?.forEach((t: string) => tags.add(t));
  });
  return Array.from(tags).sort();
}

// ─── Cities ─────────────────────────────────────────────────────────────────
export async function getAllCities(): Promise<string[]> {
  const { data, error } = await supabase
    .from('restaurants')
    .select('city');
  if (error) throw error;
  const cities = new Set<string>();
  data?.forEach((r: { city: string }) => {
    if (r.city) cities.add(r.city);
  });
  return Array.from(cities).sort();
}
