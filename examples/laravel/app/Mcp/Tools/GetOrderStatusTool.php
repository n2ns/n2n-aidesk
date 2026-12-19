<?php

declare(strict_types=1);

namespace App\Mcp\Tools;

use Illuminate\Contracts\JsonSchema\JsonSchema;
use Illuminate\JsonSchema\Types\Type;
use Laravel\Mcp\Request;
use Laravel\Mcp\Response;
use Laravel\Mcp\Server\Attributes\Description;
use Laravel\Mcp\Server\Attributes\Name;
use Laravel\Mcp\Server\Tool;

#[Name('get_order_status')]
#[Description('Look up the current shipping and payment status of a customer order by order ID.')]
class GetOrderStatusTool extends Tool
{
    /**
     * Sample dataset for the standalone example.
     * In a real Laravel app, replace this with an Eloquent query against your own database:
     *   $order = Order::query()->where('number', $orderId)->first();
     *
     * @var array<string, array{status: string, carrier: string, eta: string}>
     */
    private const SAMPLE_ORDERS = [
        'ORD-1001' => ['status' => 'shipped', 'carrier' => 'DHL', 'eta' => '2026-12-22'],
        'ORD-1002' => ['status' => 'processing', 'carrier' => 'pending', 'eta' => '2026-12-25'],
    ];

    public function handle(Request $request): Response
    {
        $validated = $request->validate([
            'order_id' => ['required', 'string', 'max:64'],
        ]);

        $orderId = strtoupper(trim($validated['order_id']));
        $order = self::SAMPLE_ORDERS[$orderId] ?? null;

        if ($order === null) {
            return Response::text("Order {$orderId} was not found.");
        }

        return Response::text(json_encode([
            'order_id' => $orderId,
            'status' => $order['status'],
            'carrier' => $order['carrier'],
            'estimated_delivery' => $order['eta'],
        ], JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE));
    }

    /**
     * @return array<string, Type>
     */
    public function schema(JsonSchema $schema): array
    {
        return [
            'order_id' => $schema->string()
                ->description('The customer order number, for example ORD-1001.')
                ->required(),
        ];
    }
}
