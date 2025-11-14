declare module 'breezeconnect' {
  export class BreezeConnect {
    constructor(config: { appKey: string });
    
    generateSession(apiSecret: string, sessionToken: string): Promise<any>;
    getCustomerDetails(sessionToken?: string): Promise<any>;
    getPortfolioHoldings(args: any): Promise<any>;
    getPortfolioPositions(): Promise<any>;
    getFunds(): Promise<any>;
    getQuotes(args: any): Promise<any>;
    getHistoricalDatav2(args: any): Promise<any>;
    placeOrder(args: any): Promise<any>;
    getOrderList(args: any): Promise<any>;
    cancelOrder(args: any): Promise<any>;
    modifyOrder(args: any): Promise<any>;
    getOptionChainQuotes(args: any): Promise<any>;
    marginCalculator(orders: any[], exchangeCode: string): Promise<any>;
    squareOff(args: any): Promise<any>;
  }
}
