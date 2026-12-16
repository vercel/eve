# @northwind/helpdesk

eve extension for Northwind Helpdesk. Maintained by the platform team; open a
request in #platform instead of editing it from an agent project.

Each agent that uses it works with one helpdesk queue.

## Configuration

| Key       | Required | Description                                                |
| --------- | -------- | ---------------------------------------------------------- |
| `token`   | yes      | Helpdesk API token                                         |
| `queue`   | yes      | Queue to work with, such as `support`                      |
| `baseUrl` | no       | API base URL. Defaults to `https://helpdesk.northwind.dev` |

## Tools

- `search_tickets`: search the queue's tickets
- `create_ticket`: open a ticket in the queue. Returns `{ id, queue, status }`
- `close_ticket`: close a ticket with a resolution. The helpdesk emails the customer
- `delete_ticket`: permanently delete a ticket
