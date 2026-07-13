import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL?.trim();
const key = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

function isValidSupabaseUrl(value) {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.endsWith(".supabase.co");
  } catch (error) {
    console.warn("Supabase URL 형식이 올바르지 않습니다.", error);
    return false;
  }
}

export const supabaseReady = isValidSupabaseUrl(url) && !!key;

export const supabase = (() => {
  if (!supabaseReady) return null;
  try {
    return createClient(url, key);
  } catch (error) {
    console.error("Supabase 클라이언트 생성 실패", error);
    return null;
  }
})();
