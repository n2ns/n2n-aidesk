<?php

declare(strict_types=1);

// Add this entry to your Laravel app's config/services.php:
return [
    'n2n_aidesk' => [
        'url' => env('N2N_AIDESK_URL', 'https://chat.example.com'),
        'secret' => env('N2N_AIDESK_SECRET', ''),
    ],
];
