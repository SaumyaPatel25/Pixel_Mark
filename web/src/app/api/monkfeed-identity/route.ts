import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

type BackendUser = {
  id: string;
  email: string;
  name?: string | null;
};

async function getCurrentUser(): Promise<BackendUser | null> {
  const cookieStore = await cookies();
  const token =
    cookieStore.get("stagetoken")?.value ||
    cookieStore.get("pm_token")?.value ||
    cookieStore.get("pmtoken")?.value;

  if (!token) return null;

  const apiBase = (process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8765").replace(/\/$/, "");
  try {
    const res = await fetch(`${apiBase}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as BackendUser;
    if (!data?.id || !data?.email) return null;
    return data;
  } catch {
    return null;
  }
}

export async function GET() {
  const secret = process.env.MONKFEED_SIGNING_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Monkfeed signing secret not configured" }, { status: 500 });
  }

  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "logged out" }, { status: 401 });

  const user_jwt = jwt.sign(
    { sub: user.id, email: user.email, ...(user.name ? { name: user.name } : {}) },
    secret,
    { algorithm: "HS256", expiresIn: "5m", jwtid: randomUUID() }
  );

  return NextResponse.json(
    { user: { user_id: user.id, email: user.email, ...(user.name ? { name: user.name } : {}) }, user_jwt },
    { headers: { "Cache-Control": "no-store" } }
  );
}
