<!doctype html>
<html lang="{{ str_replace('_', '-', app()->getLocale()) }}">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>@yield('title', config('app.name'))</title>
</head>
<body>
    <main>
        @yield('content')
    </main>

    {{-- Load the standalone n2n-chat widget served by your n2n-chat instance --}}
    <script src="{{ rtrim(config('services.n2n_chat.url'), '/') }}/widget.js" defer></script>
</body>
</html>
