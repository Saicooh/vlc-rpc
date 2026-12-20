import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]): string {
	return twMerge(clsx(inputs))
}

/** WebView2 keeps these in its console; the host logs its own half to disk. */
export const logger = console
