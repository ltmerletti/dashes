/** An MCP server that was looked at before it got on this list. */
export interface Known {
  name: string
  /** Who runs it. The server and its sign-in are on their own domains. */
  by: string
  url: string
  about: string
  /** What to ask for, so that the sign-in itself can only read. Missing if the server has no such choice. */
  scope?: string
  /** What to ask for once the owner wants something sent or changed there. Missing if Dashes only reads there. */
  change?: string
  /** Extra parts of the sign-in address that this company needs to keep a sign-in alive. */
  params?: Record<string, string>
  /** What the owner has to do first, if the company wants them to make an ID for Dashes. `back` is an https address to register. */
  client?(back?: string): string
}

const google = {
  by: 'Google',
  params: { access_type: 'offline', prompt: 'consent' },
  client: (back?: string) => `Google first wants you to make an ID for Dashes. It takes about two minutes, and it covers Gmail, Calendar, Drive and Contacts.
1. Open https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp&clientType=${back ? 'web' : 'desktop'}&isAgent=true
2. Pick or make a project and call the client Dashes.
3. ${back ? `Under Authorized redirect URIs add ${back}` : 'Choose Desktop app if it asks for a type'}
4. Continue, then copy the client ID and the client secret it shows.`,
}
const scopes = (...names: string[]) => names.map((name) => `https://www.googleapis.com/auth/${name}`).join(' ')

/**
 * Servers that a company runs itself, at its own address. To add one, check that its documentation names the
 * address, that the sign-in is on the company's domain, and what the sign-in can be limited to. Nothing here is
 * ever downloaded or run.
 */
export const known: Known[] = [
  {
    ...google,
    name: 'gmail',
    url: 'https://gmailmcp.googleapis.com/mcp/v1',
    about: 'Gmail: email',
    scope: scopes('gmail.readonly'),
    change: scopes('gmail.modify'),
  },
  {
    ...google,
    name: 'google-calendar',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    about: 'Google Calendar: events and free time',
    scope: scopes('calendar.readonly'),
    change: scopes('calendar.readonly', 'calendar.events'),
  },
  {
    ...google,
    name: 'google-drive',
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    about: 'Google Drive: files and documents',
    scope: scopes('drive.readonly'),
    // It can only change files that it made itself.
    change: scopes('drive.readonly', 'drive.file'),
  },
  {
    ...google,
    name: 'google-contacts',
    url: 'https://people.googleapis.com/mcp/v1',
    about: 'Google Contacts: names, addresses and phone numbers',
    scope: scopes('contacts.readonly'),
  },
  {
    name: 'fastmail',
    by: 'Fastmail',
    url: 'https://api.fastmail.com/mcp',
    about: 'Fastmail: email, calendar and contacts',
  },
  { name: 'notion', by: 'Notion', url: 'https://mcp.notion.com/mcp', about: 'Notion: pages and databases' },
  { name: 'linear', by: 'Linear', url: 'https://mcp.linear.app/mcp', about: 'Linear: issues and projects', scope: 'read', change: 'read write' },
  { name: 'todoist', by: 'Doist', url: 'https://ai.todoist.net/mcp', about: 'Todoist: tasks and projects' },
  { name: 'ticktick', by: 'TickTick', url: 'https://mcp.ticktick.com', about: 'TickTick: tasks and lists', scope: 'tasks:read', change: 'tasks:read tasks:write' },
  { name: 'monday', by: 'monday.com', url: 'https://mcp.monday.com/mcp', about: 'monday.com: boards and items' },
  { name: 'clickup', by: 'ClickUp', url: 'https://mcp.clickup.com/mcp', about: 'ClickUp: tasks and documents', scope: 'read', change: 'read write' },
  {
    name: 'dropbox',
    by: 'Dropbox',
    url: 'https://mcp.dropbox.com/mcp',
    about: 'Dropbox: files',
    scope: 'account_info.read files.metadata.read files.content.read',
    change: 'account_info.read files.metadata.read files.content.read files.content.write',
  },
  {
    name: 'airtable',
    by: 'Airtable',
    url: 'https://mcp.airtable.com/mcp',
    about: 'Airtable: bases and records',
    scope: 'data.records:read schema.bases:read data.recordComments:read workspacesAndBases:read',
    change: 'data.records:read data.records:write schema.bases:read data.recordComments:read workspacesAndBases:read',
  },
  { name: 'stripe', by: 'Stripe', url: 'https://mcp.stripe.com', about: 'Stripe: payments, customers and invoices' },
  { name: 'sentry', by: 'Sentry', url: 'https://mcp.sentry.dev/mcp', about: 'Sentry: errors in your apps', scope: 'org:read' },
  { name: 'vercel', by: 'Vercel', url: 'https://mcp.vercel.com', about: 'Vercel: projects, deployments and logs' },
]
