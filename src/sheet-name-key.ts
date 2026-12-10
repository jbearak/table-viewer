export function sheet_name_key(name: string): string { let out = ''; for (const ch of name) out += ch.toLowerCase(); return out; }
