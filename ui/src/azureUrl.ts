export interface AzureRef {
  org: string;
  project: string;
}

/**
 * Extracts organization and project from an Azure DevOps URL, e.g.
 * https://dev.azure.com/myorg/My%20Project/_workitems/edit/123
 * https://myorg.visualstudio.com/My%20Project/_boards/board/t/Team/Stories
 */
export function parseAzureUrl(input: string): AzureRef | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (url.hostname === "dev.azure.com") {
    return parts.length >= 2 ? { org: parts[0], project: parts[1] } : null;
  }
  const m = url.hostname.match(/^(.+)\.visualstudio\.com$/);
  if (m && parts.length >= 1) {
    return { org: m[1], project: parts[0] };
  }
  return null;
}
