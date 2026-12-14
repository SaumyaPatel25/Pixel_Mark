"use client";
import { useEffect } from "react";
import { bootMonkfeed } from "@/lib/monkfeed";

export default function MonkfeedBoot() {
  useEffect(() => { void bootMonkfeed(); }, []);
  return null;
}
