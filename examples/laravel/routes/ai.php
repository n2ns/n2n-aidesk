<?php

declare(strict_types=1);

use App\Http\Middleware\VerifyN2nAideskSecret;
use App\Mcp\Servers\SupportChatServer;
use Laravel\Mcp\Facades\Mcp;

// Expose Streamable HTTP MCP endpoint at POST /mcp/chat protected by the shared Bearer secret.
Mcp::web('/mcp/chat', SupportChatServer::class)
    ->middleware(VerifyN2nAideskSecret::class);
