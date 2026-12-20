<?php

declare(strict_types=1);

namespace App\Mcp\Tools;

use Illuminate\Contracts\JsonSchema\JsonSchema;
use Illuminate\JsonSchema\Types\Type;
use Laravel\Mcp\Request;
use Laravel\Mcp\Response;
use Laravel\Mcp\ResponseFactory;
use Laravel\Mcp\Server\Attributes\Description;
use Laravel\Mcp\Server\Attributes\Name;
use Laravel\Mcp\Server\Tool;

#[Name('get_order_status')]
#[Description('Look up the current shipping and payment status of a customer order after verifying order ownership.')]
class GetOrderStatusTool extends Tool
{
    /**
     * Sample dataset for the standalone example.
     * In a real Laravel app, replace this with an Eloquent query scoped to the verified customer, for example:
     *   $customerId = ChatSession::query()->where('session_id', $sessionId)->value('customer_id');
     *   $order = Order::query()
     *       ->where('number', $orderId)
     *       ->where(fn ($q) => $customerId !== null
     *           ? $q->where('customer_id', $customerId)
     *           : $q->where('customer_phone_last4', $phoneLast4))
     *       ->first();
     *
     * @var array<string, array{status: string, carrier: string, eta: string, phone_last4: string}>
     */
    private const SAMPLE_ORDERS = [
        'ORD-1001' => ['status' => 'shipped', 'carrier' => 'DHL', 'eta' => '2026-12-22', 'phone_last4' => '1234'],
        'ORD-1002' => ['status' => 'processing', 'carrier' => 'pending', 'eta' => '2026-12-25', 'phone_last4' => '5678'],
    ];

    public function handle(Request $request): Response|ResponseFactory
    {
        $validated = $request->validate([
            'order_id' => ['required', 'string', 'max:64'],
            'phone_last4' => ['required', 'string', 'regex:/^\d{4}$/'],
        ]);

        // Read conversation context forwarded by n2n-aidesk in tools/call params._meta.
        // Treat n2n-aidesk/session as a visitor access credential: use it only on the server
        // (for example to look up a site-side linked customer) and never return it to the model.
        $meta = $request->meta() ?? [];
        $sessionId = is_string($meta['n2n-aidesk/session'] ?? null) ? trim($meta['n2n-aidesk/session']) : '';
        $locale = is_string($meta['n2n-aidesk/locale'] ?? null) ? $meta['n2n-aidesk/locale'] : 'en';

        if ($sessionId === '') {
            return Response::text('Cannot verify the conversation session.');
        }

        $orderId = strtoupper(trim($validated['order_id']));
        $phoneLast4 = $validated['phone_last4'];
        $order = self::SAMPLE_ORDERS[$orderId] ?? null;

        // Verify ownership before disclosing order details, and use a uniform not-found message.
        if ($order === null || ! hash_equals($order['phone_last4'], $phoneLast4)) {
            return Response::text("Order {$orderId} was not found for this customer.");
        }

        $payload = json_encode([
            'order_id' => $orderId,
            'status' => $order['status'],
            'carrier' => $order['carrier'],
            'estimated_delivery' => $order['eta'],
            'locale' => $locale,
        ], JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE);

        // Return an action hint in result._meta so n2n-aidesk displays the configured action button under the reply.
        return Response::make(Response::text($payload))->withMeta([
            'n2n-aidesk/action' => 'confirm-delivery',
        ]);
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
            'phone_last4' => $schema->string()
                ->description('The last 4 digits of the phone number on the order, used to verify ownership.')
                ->required(),
        ];
    }
}
