export function avcCodecString(bytes: Uint8Array): string {
  if (bytes.length < 4) return "avc1.42E01E";
  const hex = (byte: number) => byte.toString(16).padStart(2, "0");

  return `avc1.${hex(bytes[1]!)}${hex(bytes[2]!)}${hex(bytes[3]!)}`;
}

export interface AccessUnitScan {
  isKey: boolean;
  sps: Uint8Array | null;
}

export function scanAccessUnit(buf: Uint8Array): AccessUnitScan {
  let isKey = false;
  let sps: Uint8Array | null = null;
  const len = buf.length;
  let i = 0;

  while (i + 2 < len) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      let codeLen = 0;

      if (buf[i + 2] === 1) codeLen = 3;
      else if (i + 3 < len && buf[i + 2] === 0 && buf[i + 3] === 1) codeLen = 4;

      if (codeLen) {
        const nalType = buf[i + codeLen]! & 0x1f;

        if (nalType === 7 && !sps) sps = buf.subarray(i + codeLen);

        if (nalType === 5) isKey = true;
        i += codeLen + 1;
        continue;
      }
    }

    i++;
  }

  return { isKey, sps };
}
