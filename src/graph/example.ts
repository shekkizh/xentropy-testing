import type { Workflow } from './model.js';
export const exampleWorkflow: Workflow = {
    id: 'order-fulfillment', revision: 1, name: 'Order fulfillment', services: [
        {
            id: 'inventory', revision: 1, name: 'Inventory', instructions: 'Simulate an inventory service. Start with the provided stock. Reserve the requested quantity if available, decrement stock, and return {reserved:true,sku,quantity}; otherwise return {reserved:false,reason:"out_of_stock"}.', files: [], operations: [
                {
                    id: 'reserve', name: 'Reserve inventory', inputSchema: {
                        type: 'object', required: [
                            'sku', 'quantity'
                        ], properties: {
                            sku: {
                                type: 'string'
                            }, quantity: {
                                type: 'integer', minimum: 1
                            }
                        }
                    }, outputSchema: {
                        type: 'object', required: [
                            'reserved'
                        ], properties: {
                            reserved: {
                                type: 'boolean'
                            }, sku: {
                                type: 'string'
                            }, quantity: {
                                type: 'integer'
                            }, reason: {
                                type: 'string'
                            }
                        }
                    }
                }
            ], initialState: {
                stock: {
                    'blue-widget': 10
                }
            }
        }, {
            id: 'shipping', revision: 1, name: 'Shipping', instructions: 'Simulate a shipping quote service. Return {cost:5,currency:"USD"} for US addresses and {cost:15,currency:"USD"} otherwise.', files: [], operations: [
                {
                    id: 'quote', name: 'Get shipping quote', inputSchema: {
                        type: 'object', required: [
                            'country'
                        ]
                    }, outputSchema: {
                        type: 'object', required: [
                            'cost', 'currency'
                        ]
                    }
                }
            ], initialState: {}
        }, {
            id: 'checkout', revision: 1, name: 'Checkout', instructions: 'Simulate checkout. Given an inventory reservation and shipping quote, return {accepted:true,total:quantity*20+shippingCost} if reservation is true; otherwise return {accepted:false,total:0}.', files: [], operations: [
                {
                    id: 'checkout', name: 'Checkout', outputSchema: {
                        type: 'object', required: [
                            'accepted', 'total'
                        ]
                    }
                }
            ], initialState: {}
        }
    ], nodes: [
        {
            id: 'reserve', serviceId: 'inventory', operationId: 'reserve', instanceId: 'inventory-main', mode: 'simulate', dependsOn: [], input: {}, bindings: [
                {
                    target: '', source: '$input', path: '/order'
                }
            ]
        }, {
            id: 'quote', serviceId: 'shipping', operationId: 'quote', instanceId: 'shipping-main', mode: 'simulate', dependsOn: [], input: {}, bindings: [
                {
                    target: '/country', source: '$input', path: '/country'
                }
            ]
        }, {
            id: 'checkout', serviceId: 'checkout', operationId: 'checkout', instanceId: 'checkout-main', mode: 'simulate', dependsOn: [
                'reserve', 'quote'
            ], input: {}, bindings: [
                {
                    target: '/reservation', source: 'reserve', path: '/reserved'
                }, {
                    target: '/quantity', source: '$input', path: '/order/quantity'
                }, {
                    target: '/shippingCost', source: 'quote', path: '/cost'
                }
            ]
        }
    ], tests: [
        {
            id: 'domestic-order', name: 'Domestic order', input: {
                order: {
                    sku: 'blue-widget', quantity: 2
                }, country: 'US'
            }, assertions: [
                {
                    nodeId: 'reserve', path: '/reserved', equals: true
                }, {
                    nodeId: 'checkout', path: '/accepted', equals: true
                }, {
                    nodeId: 'checkout', path: '/total', equals: 45
                }
            ]
        }
    ]
};
