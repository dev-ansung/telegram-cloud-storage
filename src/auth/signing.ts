// Signed transfer capability creation and verification (TECHNICAL.md §8.2, §12.3).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export interface SignedCapability {
  v: 1;
  sub: string;
  scope: string;
  exp: number;
  maxPartSize: number;
  methods: string[];
}

export async function signCapability(_capability: SignedCapability, _secret: string): Promise<string> {
  throw new Error("not implemented: signed capability creation (TECHNICAL.md §12.3)");
}

export async function verifyCapability(_token: string, _secret: string): Promise<SignedCapability> {
  throw new Error("not implemented: signed capability verification (TECHNICAL.md §12.3)");
}
