// Secret scanner for deterministic regex-based detection and redaction.
// Covers: .env keys, OpenAI keys, GitHub tokens, JWTs, AWS keys, SSH/private keys.

export type SecretFinding = {
  readonly type: SecretType;
  readonly match: string;
  readonly location: {
    readonly line: number;
    readonly column: number;
    readonly index: number;
    readonly length: number;
  };
};

export type SecretType =
  | "env_key"
  | "openai_key"
  | "github_token"
  | "jwt"
  | "aws_access_key"
  | "ssh_private_key";

type InternalFinding = SecretFinding & {
  readonly end: number;
};

const patterns: readonly { readonly type: SecretType; readonly regex: RegExp; readonly redact: (match: RegExpExecArray) => string }[] = [
  {
    type: "ssh_private_key",
    regex: /(-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----)/g,
    redact: () => "-----BEGIN PRIVATE KEY-----\n***REDACTED***\n-----END PRIVATE KEY-----",
  },
  {
    type: "openai_key",
    regex: /(sk-[A-Za-z0-9]{20,})/g,
    redact: () => "sk-***REDACTED***",
  },
  {
    type: "github_token",
    regex: /(gh[pousr]_[A-Za-z0-9_]{10,})/g,
    redact: () => "gh***REDACTED***",
  },
  {
    type: "jwt",
    regex: /([A-Za-z0-9-_]{10,}\.[A-Za-z0-9-_]{10,}\.[A-Za-z0-9-_]{10,})/g,
    redact: () => "***JWT_REDACTED***",
  },
  {
    type: "aws_access_key",
    regex: /((A3T|AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA)[A-Z0-9]{16})/g,
    redact: () => "AKIA***REDACTED***",
  },
  {
    type: "env_key",
    regex: /([A-Z0-9_]{8,40})=([^\r\n]{8,})/g,
    redact: (match) => `${match[1]}=***REDACTED***`,
  },
];

export function scanForSecrets(input: string): SecretFinding[] {
  return collectFindings(input).map(toPublicFinding);
}

export function redactSecrets(input: string): { readonly redacted: string; readonly findings: SecretFinding[] } {
  const findings = collectFindings(input);
  let redacted = input;

  for (const finding of [...findings].sort((a, b) => b.location.index - a.location.index)) {
    redacted = `${redacted.slice(0, finding.location.index)}${finding.match}${redacted.slice(finding.end)}`;
  }

  return {
    redacted,
    findings: findings.map(toPublicFinding),
  };
}

function toPublicFinding(finding: InternalFinding): SecretFinding {
  return {
    type: finding.type,
    match: finding.match,
    location: finding.location,
  };
}

function collectFindings(input: string): readonly InternalFinding[] {
  const matches: InternalFinding[] = [];

  for (const { type, regex, redact } of patterns) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(input))) {
      const raw = match[0];
      if (raw.length === 0) {
        regex.lastIndex += 1;
        continue;
      }

      matches.push({
        type,
        match: redact(match),
        location: {
          ...locationFor(input, match.index),
          length: raw.length,
        },
        end: match.index + raw.length,
      });
    }
  }

  return removeOverlaps(matches);
}

function removeOverlaps(findings: readonly InternalFinding[]): readonly InternalFinding[] {
  const selected: InternalFinding[] = [];
  const ordered = [...findings].sort((a, b) => {
    if (a.location.index !== b.location.index) {
      return a.location.index - b.location.index;
    }

    return b.location.length - a.location.length;
  });

  for (const finding of ordered) {
    const overlaps = selected.some((existing) => finding.location.index < existing.end && finding.end > existing.location.index);
    if (!overlaps) {
      selected.push(finding);
    }
  }

  return selected.sort((a, b) => a.location.index - b.location.index);
}

function locationFor(input: string, index: number): { readonly line: number; readonly column: number; readonly index: number } {
  const before = input.slice(0, index);
  const line = before.split(/\r?\n/).length;
  const lastNewline = before.lastIndexOf("\n");
  const column = lastNewline === -1 ? index + 1 : index - lastNewline;

  return { line, column, index };
}
