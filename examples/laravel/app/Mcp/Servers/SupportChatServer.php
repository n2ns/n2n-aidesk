<?php

declare(strict_types=1);

namespace App\Mcp\Servers;

use App\Mcp\Tools\CheckProductStockTool;
use App\Mcp\Tools\GetOrderStatusTool;
use Laravel\Mcp\Server;
use Laravel\Mcp\Server\Attributes\Instructions;
use Laravel\Mcp\Server\Attributes\Name;
use Laravel\Mcp\Server\Attributes\Version;

#[Name('Example Store Support')]
#[Version('1.0.0')]
#[Instructions('Use these tools to look up order status and product stock for customer support inquiries.')]
class SupportChatServer extends Server
{
    /**
     * @var array<int, class-string<\Laravel\Mcp\Server\Tool>>
     */
    protected array $tools = [
        GetOrderStatusTool::class,
        CheckProductStockTool::class,
    ];
}
