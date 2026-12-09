import { randomBytes } from 'crypto';

// 8 bytes aleatórios (64 bits) em base64url = 11 caracteres URL-safe, estilo YouTube.
// A unicidade é garantida pelo índice único do banco; colisão → o service tenta de novo.
export function generatePublicId(): string {
  return randomBytes(8).toString('base64url');
}
