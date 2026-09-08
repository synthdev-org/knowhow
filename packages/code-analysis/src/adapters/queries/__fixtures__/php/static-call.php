<?php

class Formatter
{
    public static function upper(string $value): string
    {
        return strtoupper($value);
    }

    public static function shout(string $value): string
    {
        return Formatter::upper($value) . '!';
    }
}
