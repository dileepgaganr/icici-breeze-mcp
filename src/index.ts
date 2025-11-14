import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { BreezeClient } from "./breeze-client.js";

import dotenv from 'dotenv'
dotenv.config()

const { BREEZE_API_KEY, BREEZE_API_SECRET, BREEZE_SESSION_TOKEN } = process.env;

if (!BREEZE_API_KEY || !BREEZE_API_SECRET || !BREEZE_SESSION_TOKEN) {
  console.error('Missing required environment variables');
  console.error('BREEZE_API_KEY:', BREEZE_API_KEY ? '✓' : '✗');
  console.error('BREEZE_API_SECRET:', BREEZE_API_SECRET ? '✓' : '✗');
  console.error('BREEZE_SESSION_TOKEN:', BREEZE_SESSION_TOKEN ? '✓' : '✗');
  process.exit(1);
}

class BreezeConnectMCPServer {
  private server: Server;
  private breezeClient: BreezeClient;

  constructor() {
    this.server = new Server(
      {
        name: "breeze-connect-mcp",
        version: "1.0.0",
      },
      {
        capabilities: {
          tools: {},
          resources: {},
        },
      }
    );

    this.breezeClient = new BreezeClient({
      apiKey: BREEZE_API_KEY!,
      apiSecret: BREEZE_API_SECRET!,
      sessionToken: BREEZE_SESSION_TOKEN!,
    });

    this.setupToolHandlers();
    this.setupErrorHandling();
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.getToolDefinitions(),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case "get_customer_details":
            return await this.breezeClient.getCustomerDetails();

          case "get_funds":
            return await this.breezeClient.getFunds();

          case "get_margins":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_margins");
            }
            return await this.breezeClient.getMargins(args as { exchangeCode: string });

          case "margin_calculator":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for margin_calculator");
            }
            return await this.breezeClient.marginCalculator(args as {
              listOfPositions: any[];
              exchangeCode: string;
            });

          case "get_demat_holdings":
            return await this.breezeClient.getDematHoldings();

          case "get_portfolio_holdings":
            return await this.breezeClient.getPortfolioHoldings({
              exchangeCode: "NSE",
              fromDate: "2025-05-01T06:00:00.000Z",
              toDate: "2025-11-11T06:00:00.000Z",
              stockCode: "",
              portfolioType: ""
            });

          case "get_portfolio_positions":
            return await this.breezeClient.getPortfolioPositions();

          case "get_quotes":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_quotes");
            }
            return await this.breezeClient.getQuotes(args as {
              stockCode: string;
              exchangeCode: string;
              expiryDate?: string;
              productType?: string;
              right?: string;
              strikePrice?: string;
            });

          case "get_option_chain_quotes":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_option_chain_quotes");
            }
            return await this.breezeClient.getOptionChainQuotes(args as {
              stockCode: string;
              exchangeCode: string;
              expiryDate: string;
              productType: string;
              right?: string;
              strikePrice?: string;
            });

          case "get_historical_data":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_historical_data");
            }
            return await this.breezeClient.getHistoricalData(args as {
              interval: string;
              fromDate: string;
              toDate: string;
              stockCode: string;
              exchangeCode: string;
              productType: string;
              expiryDate?: string;
              right?: string;
              strikePrice?: string;
            });

          case "get_order_list":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_order_list");
            }
            return await this.breezeClient.getOrderList(args as {
              exchangeCode: string;
              fromDate: string;
              toDate: string;
            });

          case "get_order_detail":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_order_detail");
            }
            return await this.breezeClient.getOrderDetail(args as {
              exchangeCode: string;
              orderId: string;
            });

          case "get_trade_list":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_trade_list");
            }
            return await this.breezeClient.getTradeList(args as {
              fromDate: string;
              toDate: string;
              exchangeCode: string;
              productType?: string;
              action?: string;
              stockCode?: string;
            });

          case "get_trade_detail":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_trade_detail");
            }
            return await this.breezeClient.getTradeDetail(args as {
              exchangeCode: string;
              orderId: string;
            });

          case "get_names":
            if (!args || typeof args !== 'object') {
              throw new Error("Missing required arguments for get_names");
            }
            return await this.breezeClient.getNames(args as {
              exchangeCode: string;
              stockCode: string;
            });

          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        console.error(`[Tool Error] ${name}:`, error);
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  private getToolDefinitions(): Tool[] {
    return [
      {
        name: "get_customer_details",
        description: "Retrieve customer account details and profile information including user details, segments allowed, exchange status, and last login time",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },

      {
        name: "get_funds",
        description: "Get available funds and margin details including bank balance, allocated amounts for equity/FNO/commodity/currency, and blocked amounts by trade",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "get_margins",
        description: "Get margin details for a specific exchange (NSE or NFO) including cash limit, allocated amount, blocked by trade, and ISEC margin",
        inputSchema: {
          type: "object",
          properties: {
            exchangeCode: {
              type: "string",
              description: "Exchange code: NSE, NFO",
              enum: ["NSE", "NFO"],
            },
          },
          required: ["exchangeCode"],
        },
      },
      {
        name: "margin_calculator",
        description: "Calculate margin requirements for potential trades (read-only calculation, does not execute any trades). Returns span margin, non-span margin, order value, and total margin required",
        inputSchema: {
          type: "object",
          properties: {
            list_of_positions: {
              type: "array",
              description: "Array of position objects to calculate margin for",
              items: {
                type: "object",
                properties: {
                  strike_price: { type: "string", description: "Strike price (0 for futures)" },
                  quantity: { type: "string", description: "Quantity" },
                  right: { type: "string", description: "call, put, or others", enum: ["call", "put", "others"] },
                  product: { type: "string", description: "futures or options", enum: ["futures", "options"] },
                  action: { type: "string", description: "buy or sell", enum: ["buy", "sell"] },
                  price: { type: "string", description: "Price" },
                  expiry_date: { type: "string", description: "Expiry date (e.g., 27-Feb-2025)" },
                  stock_code: { type: "string", description: "Stock code (e.g., NIFTY, CNXBAN)" },
                },
                required: ["strike_price", "quantity", "right", "product", "action", "price", "expiry_date", "stock_code"],
              },
            },
            exchangeCode: {
              type: "string",
              description: "Exchange code (typically NFO for F&O)",
              enum: ["NFO", "NSE"],
            },
          },
          required: ["list_of_positions", "exchangeCode"],
        },
      },

      {
        name: "get_demat_holdings",
        description: "Get demat holdings including stock code, ISIN, total quantity, available quantity, and blocked quantity",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "get_portfolio_holdings",
        description: "Get portfolio holdings with optional filters for exchange, date range, stock code, and portfolio type. NOTE: exchangeCode is required",
        inputSchema: {
          type: "object",
          properties: {
            exchangeCode: {
              type: "string",
              description: "Exchange code (NSE, BSE, or NFO) - defaults to NSE",
              enum: ["NSE", "BSE", "NFO"]
            },
            fromDate: { type: "string", description: "From date in ISO 8601 format (optional - defaults to 1 year ago)" },
            toDate: { type: "string", description: "To date in ISO 8601 format (optional - defaults to today)" },
            stockCode: { type: "string", description: "Stock code filter (optional - empty string for all stocks)" },
            portfolioType: { type: "string", description: "Portfolio type filter (optional - empty string for all types)" },
          },
          required: ["exchangeCode"],
        },
      },
      {
        name: "get_portfolio_positions",
        description: "Get current open portfolio positions including stock details, quantity, average price, current price, and PnL",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },

      {
        name: "get_quotes",
        description: "Get live market quotes for stocks/instruments including LTP, open, high, low, close, volume, and other market data",
        inputSchema: {
          type: "object",
          properties: {
            stockCode: { type: "string", description: "Stock symbol (e.g., ITC, RELIND, NIFTY)" },
            exchangeCode: { type: "string", description: "Exchange code", enum: ["NSE", "BSE", "NFO"] },
            expiryDate: { type: "string", description: "Expiry date for F&O in ISO 8601 format (optional)" },
            productType: { type: "string", description: "Product type", enum: ["cash", "futures", "options"] },
            right: { type: "string", description: "For options: call, put, or others", enum: ["call", "put", "others"] },
            strike_price: { type: "string", description: "Strike price for options (optional)" },
          },
          required: ["stockCode", "exchangeCode"],
        },
      },
      {
        name: "get_option_chain_quotes",
        description: "Get option chain data for a stock including all strikes, premiums, Greeks, open interest, and volume",
        inputSchema: {
          type: "object",
          properties: {
            stockCode: { type: "string", description: "Underlying stock (e.g., NIFTY, BANKNIFTY)" },
            exchangeCode: { type: "string", description: "Exchange code (typically NFO)", enum: ["NFO"] },
            expiryDate: { type: "string", description: "Expiry date in ISO 8601 format" },
            productType: { type: "string", description: "Product type (typically options)", enum: ["options"] },
            right: { type: "string", description: "call, put, or all (optional)", enum: ["call", "put", "all"] },
            strike_price: { type: "string", description: "Specific strike price or range (optional)" },
          },
          required: ["stockCode", "exchangeCode", "expiryDate", "productType"],
        },
      },
      {
        name: "get_historical_data",
        description: "Get historical OHLC (Open, High, Low, Close) data with volume and other market statistics for technical analysis and charting",
        inputSchema: {
          type: "object",
          properties: {
            interval: { type: "string", description: "Time interval", enum: ["1minute", "5minute", "30minute", "1day"] },
            fromDate: { type: "string", description: "From date in ISO 8601 format" },
            toDate: { type: "string", description: "To date in ISO 8601 format" },
            stockCode: { type: "string", description: "Stock symbol" },
            exchangeCode: { type: "string", description: "Exchange code", enum: ["NSE", "BSE", "NFO"] },
            productType: { type: "string", description: "Product type", enum: ["cash", "futures", "options", "btst", "margin"] },
            expiryDate: { type: "string", description: "Expiry date for F&O in ISO 8601 format (optional)" },
            right: { type: "string", description: "For options: call, put, or others (optional)", enum: ["call", "put", "others"] },
            strike_price: { type: "string", description: "Strike price for options (optional)" },
          },
          required: ["interval", "fromDate", "toDate", "stockCode", "exchangeCode", "productType"],
        },
      },

      // ==================== ORDER TRACKING (READ-ONLY) ====================
      {
        name: "get_order_list",
        description: "Get list of orders within a date range (max 10 days) including order status, pending quantity, executed quantity, and prices",
        inputSchema: {
          type: "object",
          properties: {
            exchangeCode: { type: "string", description: "Exchange code", enum: ["NSE", "BSE", "NFO"] },
            fromDate: { type: "string", description: "From date in ISO 8601 format (max 10 days before toDate)" },
            toDate: { type: "string", description: "To date in ISO 8601 format" },
          },
          required: ["exchangeCode", "fromDate", "toDate"],
        },
      },
      {
        name: "get_order_detail",
        description: "Get detailed information for a specific order by order ID including all order attributes, status, and execution details",
        inputSchema: {
          type: "object",
          properties: {
            exchangeCode: { type: "string", description: "Exchange code", enum: ["NSE", "BSE", "NFO"] },
            order_id: { type: "string", description: "Order ID received during order placement" },
          },
          required: ["exchangeCode", "order_id"],
        },
      },
      {
        name: "get_trade_list",
        description: "Get executed trade history with optional filters for exchange, product type, action, and stock code",
        inputSchema: {
          type: "object",
          properties: {
            fromDate: { type: "string", description: "From date in ISO 8601 format" },
            toDate: { type: "string", description: "To date in ISO 8601 format" },
            exchangeCode: { type: "string", description: "Exchange code", enum: ["NSE", "BSE", "NFO"] },
            productType: { type: "string", description: "Product type filter (optional)", enum: ["cash", "futures", "options"] },
            action: { type: "string", description: "Trade action filter (optional)", enum: ["buy", "sell"] },
            stockCode: { type: "string", description: "Stock code filter (optional)" },
          },
          required: ["fromDate", "toDate", "exchangeCode"],
        },
      },
      {
        name: "get_trade_detail",
        description: "Get detailed information for a specific executed trade including trade price, quantity, timestamp, and charges",
        inputSchema: {
          type: "object",
          properties: {
            exchangeCode: { type: "string", description: "Exchange code", enum: ["NSE", "BSE", "NFO"] },
            order_id: { type: "string", description: "Order ID" },
          },
          required: ["exchangeCode", "order_id"],
        },
      },

      {
        name: "get_names",
        description: "Search for instrument/stock names by partial or full stock code to find correct symbols",
        inputSchema: {
          type: "object",
          properties: {
            exchangeCode: { type: "string", description: "Exchange code", enum: ["NSE", "BSE", "NFO"] },
            stockCode: { type: "string", description: "Partial or full stock code to search" },
          },
          required: ["exchangeCode", "stockCode"],
        },
      },
    ];
  }

  private setupErrorHandling() {
    this.server.onerror = (error) => {
      console.error("[MCP Error]", error);
    };

    process.on("SIGINT", async () => {
      console.error("[Server] Shutting down gracefully...");
      await this.server.close();
      process.exit(0);
    });
  }

  async run() {
    try {
      console.error("[Server] Initializing Breeze client...");
      await this.breezeClient.initialize();
      console.error("[Server] Breeze client initialized");

      console.error("[Server] Starting MCP server on stdio...");
      const transport = new StdioServerTransport();
      await this.server.connect(transport);

      console.error("[Server] ✓ Breeze Connect MCP Server running successfully");
    } catch (error) {
      console.error("[Server] Failed to start:", error);
      process.exit(1);
    }
  }
}

const server = new BreezeConnectMCPServer();
server.run().catch((error) => {
  console.error("[Server] Fatal error:", error);
  process.exit(1);
});
