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

#[Name('check_product_stock')]
#[Description('Check whether a product SKU is currently in stock and how many units are available.')]
class CheckProductStockTool extends Tool
{
    /**
     * Sample inventory for the standalone example.
     * In a real Laravel app, query your Product model or inventory service here.
     *
     * @var array<string, array{name: string, in_stock: bool, quantity: int}>
     */
    private const SAMPLE_STOCK = [
        'ROUTER-X1' => ['name' => 'Wi-Fi 7 Fiber Router X1', 'in_stock' => true, 'quantity' => 14],
        'MESH-M2' => ['name' => 'Mesh Node M2', 'in_stock' => false, 'quantity' => 0],
    ];

    public function handle(Request $request): Response
    {
        $validated = $request->validate([
            'sku' => ['required', 'string', 'max:64'],
        ]);

        $sku = strtoupper(trim($validated['sku']));
        $item = self::SAMPLE_STOCK[$sku] ?? null;

        if ($item === null) {
            return Response::text("Product SKU {$sku} was not found.");
        }

        return Response::text(json_encode([
            'sku' => $sku,
            'name' => $item['name'],
            'in_stock' => $item['in_stock'],
            'quantity' => $item['quantity'],
        ], JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE));
    }

    /**
     * @return array<string, Type>
     */
    public function schema(JsonSchema $schema): array
    {
        return [
            'sku' => $schema->string()
                ->description('The product SKU code, for example ROUTER-X1.')
                ->required(),
        ];
    }
}
