<?php

declare(strict_types=1);

// Add this entry to your Laravel app's config/services.php:
return [
    'n2n_chat' => [
        'url' => env('N2N_CHAT_URL', 'https://chat.example.com'),
        'secret' => env('N2N_CHAT_SECRET', ''),
    ],
];
