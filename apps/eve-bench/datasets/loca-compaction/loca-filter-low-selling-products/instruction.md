Please help me check which products are in my shop, filter out those that have been in stock for more than 90 days and have sold fewer than 10 units in the past 30 days. Move them to a product category named **"Outlet/Clearance"** (the "/" is part of the name). Also, send an email to each of the subscribed customers.

You can find the email template under the workspace, and include the products in a file named **discount_products.csv** as an attachment when sending (strictly follow the format of the discount_products.csv file under the workspace).

Please sort the products by stock-in time from earliest to latest; if the stock-in time is the same, then sort by discount ratio from smallest to largest.

The subscriber information is in **subscriber.json**.

Your workspace is the current directory (`/task/agent_workspace`); it holds `admin_credentials.txt`, `blog_template.md`, `discount_products.csv`, `email_template.txt` and `subscriber.json`. The store and the mailbox are the `woocommerce` and `email` MCP servers, and the mail server reads attachments from that same directory, so pass attachment paths as `/task/agent_workspace/<file>`.
