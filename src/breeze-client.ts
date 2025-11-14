import { BreezeConnect } from "breezeconnect";
import {
  CallToolResult,
  TextContent,
} from "@modelcontextprotocol/sdk/types.js";

interface BreezeConfig {
  apiKey: string;
  apiSecret: string;
  sessionToken: string;
}

export class BreezeClient {
  private breeze: any;
  private config: BreezeConfig;

  constructor(config: BreezeConfig) {
    this.config = config;
    this.breeze = new BreezeConnect({ appKey: config.apiKey });
  }

  async initialize(): Promise<void> {
    try {
      await this.breeze.generateSession(
        this.config.apiSecret,
        this.config.sessionToken
      );
      console.error("[Breeze] Session initialized successfully");
    } catch (error) {
      console.error("[Breeze] Failed to initialize session:", error);
      throw error;
    }
  }

  private formatSuccessResponse(data:any): CallToolResult {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        } as TextContent,
      ],
    };
  }

  private formatErrorResponse(error: any): CallToolResult {
    const errorMessage =
      error instanceof Error ? error.message : String(error);
    console.error("[Breeze] API Error:", errorMessage);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: errorMessage,
              details: error instanceof Error ? error.stack : error,
            },
            null,
            2
          ),
        } as TextContent,
      ],
      isError: true,
    };
  }


  async getCustomerDetails(): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getCustomerDetails();
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }


  async getFunds(): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getFunds();
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async getMargins(args: { exchangeCode: string }): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getMargins(
        args.exchangeCode
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async marginCalculator(args: {
    listOfPositions: any[];
    exchangeCode: string;
  }): Promise<CallToolResult> {
    try {
      const data = await this.breeze.marginCalculator(
        args.listOfPositions,
        args.exchangeCode
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }


  async getDematHoldings(): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getDematHoldings(
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async getPortfolioHoldings(args: any): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getPortfolioHoldings(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      console.error(args)
      return this.formatErrorResponse(error);
    }
  }

  async getPortfolioPositions(): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getPortfolioPositions(
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }


  async getQuotes(args: any): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getQuotes(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async getOptionChainQuotes(args: any): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getOptionChainQuotes(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async getHistoricalData(args: any): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getHistoricalDatav2(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }


  async getOrderList(args: any): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getOrderList(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async getOrderDetail(args: {
    exchangeCode: string;
    orderId: string;
  }): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getOrderDetail(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async getTradeList(args: any): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getTradeList(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }

  async getTradeDetail(args: {
    exchangeCode: string;
    orderId: string;
  }): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getTradeDetail(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }


  async getNames(args: {
    exchangeCode: string;
    stockCode: string;
  }): Promise<CallToolResult> {
    try {
      const data = await this.breeze.getNames(
        args
      );
      return this.formatSuccessResponse(data);
    } catch (error) {
      return this.formatErrorResponse(error);
    }
  }
}
