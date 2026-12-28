import { findMatchingLine, type MatchResult } from './text-hook-matcher';
      this.handleIncomingHook(rawText);
  private handleIncomingHook(rawText: string): void {
    const match: MatchResult | null = findMatchingLine(