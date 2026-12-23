export function scanRepo(rootDir?: string): {
  totalFilesScanned: number;
  violations: string[];
  warnings: string[];
};
